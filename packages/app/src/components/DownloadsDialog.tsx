import { useEffect, useState } from 'react';
import { Icon, Modal } from './Modal.js';
import './DownloadsDialog.css';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const REPO_URL = 'https://github.com/AV-01/cpTimer';
const RELEASES_URL = `${REPO_URL}/releases`;
const IOS_LATEST_IPA = `${RELEASES_URL}/download/cubevision-ios-v1.6.2-b11/CubeVision-1.6.2-b11-930e2e6-TableHands.ipa`;
const IOS_PREV_IPA = `${RELEASES_URL}/download/cubevision-ios-v1.6.0-b9/CubeVision-1.6.0-b9-4aeb02b-TableHands.ipa`;
const IOS_BASELINE_IPA = `${RELEASES_URL}/download/cubevision-ios-v1.5.1-b8/CubeVision-1.5.1-b8-803f3f5-NativeANE.ipa`;

const DESKTOP_CMD_UNIX = 'git clone https://github.com/AV-01/cpTimer.git && cd cpTimer && npm ci && npm run desktop';
const DESKTOP_CMD_WIN = 'git clone https://github.com/AV-01/cpTimer.git; cd cpTimer; npm ci; npm run desktop';

interface Props {
  open: boolean;
  onClose: () => void;
}

export function DownloadsDialog({ open, onClose }: Props) {
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const copyCommand = async (key: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const triggerInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === 'accepted') setInstalled(true);
    setInstallPrompt(null);
  };

  return (
    <Modal open={open} onClose={onClose} title="Apps & downloads" className="downloads-dialog">
      <div className="downloads-content">
        <p className="downloads-intro">
          Get cpTimer and CubeVision across iPhone/iOS, Linux, Windows, and the web.
        </p>

        <section className="downloads-card" aria-labelledby="dl-ios">
          <div className="downloads-card-head">
            <h3 id="dl-ios">iPhone / iOS — CubeVision</h3>
            <span className="downloads-badge">IPA · Sideload</span>
          </div>
          <p>
            Offline native SwiftUI + Core ML cube tracker. Unsigned <code>.ipa</code> files are installed with{' '}
            <strong>iloader</strong> (free signing slot).
          </p>
          <div className="downloads-actions">
            <a className="downloads-btn primary" href={IOS_LATEST_IPA} target="_blank" rel="noreferrer">
              <Icon name="download" size={16} />
              <span>1.6.2 (b11) SolveHistory</span>
            </a>
            <a className="downloads-btn" href={IOS_PREV_IPA} target="_blank" rel="noreferrer">
              <Icon name="download" size={16} />
              <span>1.6.0 (b9) TableHands</span>
            </a>
            <a className="downloads-btn" href={IOS_BASELINE_IPA} target="_blank" rel="noreferrer">
              <Icon name="download" size={16} />
              <span>1.5.1 (b8) NativeANE</span>
            </a>
            <a className="downloads-btn subtle" href={RELEASES_URL} target="_blank" rel="noreferrer">
              All releases
            </a>
          </div>
          <p className="downloads-note">
            Newer commits on <code>native/cube-vision</code> add the native OLL/PLL trainer, top-view diagrams, and
            Dark/Light/System appearance (in CI Actions artifacts before the next Release cut).
          </p>
        </section>

        <section className="downloads-card" aria-labelledby="dl-linux">
          <div className="downloads-card-head">
            <h3 id="dl-linux">Linux — Desktop</h3>
            <span className="downloads-badge muted">Build from source</span>
          </div>
          <p>
            Run the local Chromium app window with the C++17 CFOP engine using Node.js 22.13+, CMake, a C++17 compiler,
            and Chromium/Chrome. A portable Linux bundle workflow (<code>desktop-release.yml</code>) is included for
            Actions builds; no signed installer is published yet.
          </p>
          <div className="downloads-cmd">
            <code>{DESKTOP_CMD_UNIX}</code>
            <button
              type="button"
              className="downloads-copy"
              onClick={() => void copyCommand('linux', DESKTOP_CMD_UNIX)}
            >
              {copiedKey === 'linux' ? 'Copied' : 'Copy'}
            </button>
          </div>
        </section>

        <section className="downloads-card" aria-labelledby="dl-windows">
          <div className="downloads-card-head">
            <h3 id="dl-windows">Windows — Desktop</h3>
            <span className="downloads-badge muted">Build from source</span>
          </div>
          <p>
            Run the local desktop window from PowerShell with Node.js 22.13+, CMake, C++17 build tools, and
            Chrome/Edge/Chromium. A portable Windows zip workflow (<code>desktop-release.yml</code>) is included for
            Actions builds; no signed installer is published yet.
          </p>
          <div className="downloads-cmd">
            <code>{DESKTOP_CMD_WIN}</code>
            <button
              type="button"
              className="downloads-copy"
              onClick={() => void copyCommand('windows', DESKTOP_CMD_WIN)}
            >
              {copiedKey === 'windows' ? 'Copied' : 'Copy'}
            </button>
          </div>
        </section>

        <section className="downloads-card" aria-labelledby="dl-web">
          <div className="downloads-card-head">
            <h3 id="dl-web">Web app (PWA) — All platforms</h3>
            <span className="downloads-badge">Ready now</span>
          </div>
          <p>
            Works on iPhone/iOS Safari, Linux, Windows, and macOS with solve history, <code>ao5</code>,{' '}
            <code>ao12</code>, <code>ao100</code>, and local camera reconstruction.
          </p>
          <div className="downloads-actions">
            {installPrompt && !installed ? (
              <button type="button" className="downloads-btn primary" onClick={() => void triggerInstall()}>
                <Icon name="download" size={16} />
                <span>Install web app</span>
              </button>
            ) : installed ? (
              <span className="downloads-installed">Installed on this device</span>
            ) : (
              <span className="downloads-note inline">
                iPhone/iOS Safari: Share → <strong>Add to Home Screen</strong>. Linux/Windows Chrome or Edge: browser
                menu → <strong>Install app</strong>.
              </span>
            )}
            <a className="downloads-btn subtle" href={REPO_URL} target="_blank" rel="noreferrer">
              GitHub repo
            </a>
          </div>
        </section>
      </div>
    </Modal>
  );
}
