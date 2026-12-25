import Foundation
import SwiftUI
import UIKit
import WebKit

/// The numerical core runs in a terminable WebKit worker, not the app's JSContext.
/// Core ML, camera frames and optical flow stay native. No page or model is fetched.
@MainActor
final class CoreRuntime: NSObject, WKNavigationDelegate {
    private static let surface = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    private let webView: WKWebView
    private var loading: CheckedContinuation<Void, Error>?
    private var pending: [UUID: CheckedContinuation<String, Error>] = [:]
    private var failed: Error?
    private(set) var environmentDescription = "WebKit worker (execution tier and per-op hardware are not measured)"
    var isAvailable: Bool { failed == nil }

    static func make(source: String? = nil) async throws -> CoreRuntime {
        let script: String
        if let source { script = source }
        else {
            guard let url = Bundle.main.url(forResource: "CubeCore", withExtension: "js") else {
                throw failure("The bundled reconstruction core is missing.")
            }
            script = try String(contentsOf: url, encoding: .utf8)
        }
        let runtime = try CoreRuntime(source: script)
        try await runtime.load()
        runtime.environmentDescription = "WebKit worker · \(try await runtime.call("__runtime"))"
        return runtime
    }

    private init(source: String) throws {
        let worker = source + "\n" + Self.workerDispatcher
        let encoded = try JSONSerialization.data(withJSONObject: [worker])
        guard let literal = String(data: encoded, encoding: .utf8) else { throw Self.failure("Could not bundle the worker source.") }
        let bootstrap = "const cubeWorkerSource = (\(literal))[0];\n" + Self.pageDispatcher
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.addUserScript(WKUserScript(source: bootstrap,
            injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        webView = WKWebView(frame: Self.surface.bounds, configuration: configuration)
        super.init()
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.isUserInteractionEnabled = false
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        // Keep a foreground page in the window hierarchy. This does not grant JIT,
        // ANE access, background execution, or immunity from WebKit scheduling.
        for previous in Self.surface.subviews { previous.removeFromSuperview() }
        Self.surface.addSubview(webView)
    }

    private func load() async throws {
        try await withCheckedThrowingContinuation { continuation in
            loading = continuation
            webView.loadHTMLString(Self.document, baseURL: URL(string: "https://cubevision.invalid/"))
        }
    }

    func call(_ method: String, _ arguments: [Any] = []) async throws -> String {
        if let failed { throw failed }
        let id = UUID()
        return try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                pending[id] = continuation
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    do {
                        let value = try await self.webView.callAsyncJavaScript(
                            "return await globalThis.CubeHost.call(method, args);",
                            arguments: ["method": method, "args": arguments], in: nil, contentWorld: .page)
                        guard let waiting = self.pending.removeValue(forKey: id) else { return }
                        if let text = value as? String { waiting.resume(returning: text) }
                        else { waiting.resume(throwing: Self.failure("The worker returned an invalid response for \(method).")) }
                    } catch {
                        guard let waiting = self.pending.removeValue(forKey: id) else { return }
                        let native = error as NSError
                        let message = native.userInfo["WKJavaScriptExceptionMessage"] as? String ?? native.localizedDescription
                        let failure = NSError(domain: "CubeVision.WebCore", code: native.code,
                            userInfo: [NSLocalizedDescriptionKey: message, NSUnderlyingErrorKey: native])
                        if message.contains("[worker-unavailable]") { self.fail(failure) }
                        waiting.resume(throwing: failure)
                    }
                }
            }
        }, onCancel: { [weak self] in
            Task { @MainActor in try? await self?.cancel() }
        })
    }

    /// The page remains responsive while its worker is inside synchronous search.
    /// terminate() interrupts that worker; stopLoading() alone cannot do this.
    func cancel() async throws {
        if let failed { throw failed }
        // Resolve native awaiters even if WebKit's Promise-rejection callback is late.
        let waiting = pending
        pending.removeAll()
        for continuation in waiting.values { continuation.resume(throwing: CancellationError()) }
        _ = try await webView.callAsyncJavaScript("globalThis.CubeHost.cancel(); return true;",
            arguments: [:], in: nil, contentWorld: .page)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let continuation = loading
        loading = nil
        continuation?.resume()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fail(Self.failure("WebKit stopped the on-device reconstruction process. The original video is preserved; retry reconstruction."))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let localDocument = url?.absoluteString == "about:blank" || url?.absoluteString == "https://cubevision.invalid/"
        decisionHandler(localDocument && navigationAction.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }

    private func fail(_ error: Error) {
        failed = error
        let continuation = loading
        loading = nil
        continuation?.resume(throwing: error)
        let waiting = pending
        pending.removeAll()
        for continuation in waiting.values { continuation.resume(throwing: error) }
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "CubeVision.WebCore", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    static func hostSurface() -> UIView { surface }

    private static let document = """
    <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'"></head><body></body></html>
    """

    private static let workerDispatcher = """
    self.onmessage = async ({data: {id, method, args}}) => {
      try {
        const value = method === '__runtime'
          ? {runtime:'WebKit dedicated worker', secureContext:self.isSecureContext,
             userAgent:self.navigator.userAgent, networkRequired:false}
          : await globalThis.CubeCore[method](...args);
        self.postMessage({id, value: typeof value === 'string' ? value : JSON.stringify(value ?? null)});
      } catch (error) {
        // Safari's stack can contain only frames, without the error message.
        const message = String(error);
        const detail = error?.stack ? message + ' | ' + String(error.stack) : message;
        self.postMessage({id, error:detail.slice(0, 4000)});
      }
    };
    """

    private static let pageDispatcher = """
    (() => {
      let worker = null;
      let sequence = 0;
      const pending = new Map();
      function rejectAll(message) {
        for (const item of pending.values()) item.reject(new Error(message));
        pending.clear();
      }
      function start() {
        const url = URL.createObjectURL(new Blob([cubeWorkerSource], {type:'text/javascript'}));
        const active = new Worker(url);
        worker = active;
        URL.revokeObjectURL(url);
        active.onmessage = ({data}) => {
          if (worker !== active) return;
          const item = pending.get(data.id);
          if (!item) return;
          pending.delete(data.id);
          if (data.error) item.reject(new Error(data.error)); else item.resolve(data.value);
        };
        active.onerror = event => {
          if (worker !== active) return;
          rejectAll('[worker-unavailable] ' + (event.message || 'The reconstruction worker failed.'));
          active.terminate(); worker = null;
        };
        active.onmessageerror = () => {
          if (worker !== active) return;
          rejectAll('[worker-unavailable] The reconstruction worker returned an unreadable message.');
          active.terminate(); worker = null;
        };
      }
      globalThis.CubeHost = {
        call(method, args) {
          if (!worker) return Promise.reject(new Error('[worker-unavailable] The worker stopped. Retry reconstruction.'));
          return new Promise((resolve, reject) => {
            const id = ++sequence;
            pending.set(id, {resolve, reject});
            worker.postMessage({id, method, args});
          });
        },
        cancel() {
          worker?.terminate(); worker = null;
          rejectAll('Reconstruction cancelled. The original recording was kept.');
          start();
        }
      };
      start();
    })();
    """
}

/// A one-pixel engine surface, not a second web UI or a remote page.
struct CoreRuntimeHost: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView { CoreRuntime.hostSurface() }
    func updateUIView(_ uiView: UIView, context: Context) {}
}
