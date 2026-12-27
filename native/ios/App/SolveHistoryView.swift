import Charts
import SwiftUI

struct SolveHistoryView: View {
    let entries: [SolveHistoryEntry]
    let storageNotice: String?
    var colorScheme: ColorScheme? = .dark
    var openTrainer: (() -> Void)? = nil
    let openReview: (SolveHistoryEntry) -> Void
    @Environment(\.dismiss) private var dismiss

    private let columns = [GridItem(.adaptive(minimum: 95), spacing: 10)]

    var body: some View {
        let stats = SolveHistoryStats(entries)
        NavigationStack {
            List {
                if let storageNotice { Text(storageNotice).font(.footnote).foregroundStyle(.orange) }
                Section {
                    LazyVGrid(columns: columns, spacing: 10) {
                        metric("Best single", formatSolveTime(stats.best))
                        metric("Mean", formatSolveTime(stats.mean))
                        metric("Solves", "\(stats.count)")
                        metric("ao5", formatSolveTime(stats.ao5))
                        metric("ao12", formatSolveTime(stats.ao12))
                        metric("ao100", formatSolveTime(stats.ao100))
                    }
                    Text("Mean uses \(stats.completed) valid times. Averages include penalties.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if entries.suffix(30).filter({ $0.effectiveMs.isFinite }).count > 1 {
                    Section("Recent times") {
                        Chart {
                            ForEach(entries.suffix(30)) { entry in
                                if entry.effectiveMs.isFinite {
                                    PointMark(x: .value("Date", entry.date),
                                              y: .value("Seconds", entry.effectiveMs / 1_000))
                                        .foregroundStyle(.mint)
                                }
                            }
                        }
                        .chartYScale(domain: .automatic(includesZero: false))
                        .chartXAxis(.hidden)
                        .frame(height: 120)
                        .accessibilityLabel("Recent solve times in seconds, oldest to newest")
                    }
                }
                Section("History") {
                    if entries.isEmpty {
                        Text("Finished solves will appear here.").foregroundStyle(.secondary)
                    }
                    ForEach(entries.reversed()) { entry in
                        if entry.hasReview {
                            Button { openReview(entry) } label: {
                                HStack {
                                    row(entry)
                                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        } else {
                            row(entry)
                        }
                    }
                }
            }
            .navigationTitle("Solve history")
            .toolbar {
                if let openTrainer {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { openTrainer() } label: {
                            Label("OLL / PLL", systemImage: "target")
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .preferredColorScheme(colorScheme)
    }

    private func metric(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.title3.weight(.semibold).monospacedDigit())
                .lineLimit(1).minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Color.mint.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
    }

    private func row(_ entry: SolveHistoryEntry) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(entry.date, format: .dateTime.month().day().hour().minute())
                    .font(.caption).foregroundStyle(.secondary)
                Text(entry.scramble).font(.caption.monospaced()).lineLimit(2)
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 4) {
                Text(formatSolveTime(entry.effectiveMs)).font(.headline.monospacedDigit())
                if entry.penalty == .plusTwo { Text("+2 included").font(.caption2).foregroundStyle(.secondary) }
            }
        }
        .padding(.vertical, 3)
    }
}

func formatSolveTime(_ milliseconds: Double?) -> String {
    guard let milliseconds else { return "—" }
    guard milliseconds.isFinite else { return "DNF" }
    return String(format: "%.2f", milliseconds / 1_000)
}
