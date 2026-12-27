import SwiftUI

struct LastLayerTrainerView: View {
    let solveObservations: [LastLayerObservation]
    @State var state: LastLayerPersistedState
    let onSave: (LastLayerPersistedState) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var selectedSet: LastLayerSet = .pll
    @State private var drillPool: [LastLayerCase] = []
    @State private var drillIndex = 0
    @State private var showAlg = false
    @State private var running = false
    @State private var startedAt: Date?
    @State private var lastDrillMs: Double?

    private var allObservations: [LastLayerObservation] {
        solveObservations + state.drills
    }

    private var stats: [LastLayerCaseStats] {
        LastLayerCatalog.summarize(set: selectedSet, observations: allObservations, statuses: state.statuses)
    }

    var body: some View {
        NavigationStack {
            Group {
                if !drillPool.isEmpty {
                    drillScreen
                } else {
                    catalogScreen
                }
            }
            .navigationTitle(drillPool.isEmpty ? "OLL / PLL trainer" : "Drill")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if !drillPool.isEmpty {
                        Button("Back") {
                            stopTimer(record: false)
                            drillPool = []
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        stopTimer(record: false)
                        dismiss()
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private var catalogScreen: some View {
        let rows = stats
        let learned = rows.filter { $0.status == .learned }.count
        let seen = rows.filter { $0.totalCount > 0 }.count
        let weak = LastLayerCatalog.rankedWeak(from: rows)
        let grouped = Dictionary(grouping: rows, by: { $0.caseDef.group })
        let groupOrder = selectedSet == .pll
            ? LastLayerCatalog.pllGroups.map(\.0)
            : LastLayerCatalog.ollGroups.map(\.0)

        return List {
            Section {
                Picker("Case set", selection: $selectedSet) {
                    ForEach(LastLayerSet.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .pickerStyle(.segmented)

                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(learned)/\(rows.count) learned").font(.headline)
                        Text("\(seen) seen across your solves & drills")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                }

                HStack(spacing: 10) {
                    Button {
                        let pool = weak.prefix(12).map(\.caseDef)
                        startDrill(pool.isEmpty ? rows.map(\.caseDef) : Array(pool))
                    } label: {
                        Text("Drill weak").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.mint)

                    Button {
                        startDrill(rows.map(\.caseDef))
                    } label: {
                        Text("Drill all \(rows.count)").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                }
            }

            if !weak.isEmpty {
                Section("Needs work") {
                    ForEach(weak.prefix(6), id: \.caseDef.id) { row in
                        caseRow(row)
                    }
                }
            }

            ForEach(groupOrder, id: \.self) { group in
                if let groupRows = grouped[group], !groupRows.isEmpty {
                    Section(group) {
                        ForEach(groupRows, id: \.caseDef.id) { row in
                            caseRow(row)
                        }
                    }
                }
            }
        }
    }

    private func caseRow(_ row: LastLayerCaseStats) -> some View {
        Button {
            startDrill([row.caseDef])
        } label: {
            HStack(spacing: 12) {
                Circle()
                    .fill(statusColor(row.status))
                    .frame(width: 10, height: 10)
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.caseDef.displayName).font(.body.weight(.medium))
                    Text(subtitle(row)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text(formatSolveTime(row.avgMs))
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                    if let best = row.bestMs {
                        Text("best \(formatSolveTime(best))")
                            .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .trailing) {
            Button(row.status == .learned ? "Learning" : "Learned") {
                setStatus(row.status == .learned ? .learning : .learned, for: row.caseDef.id)
            }
            .tint(row.status == .learned ? .orange : .mint)
        }
    }

    private var drillScreen: some View {
        let current = drillPool[drillIndex % drillPool.count]
        let row = stats.first { $0.caseDef.id == current.id }

        return VStack(spacing: 18) {
            VStack(spacing: 6) {
                Text(current.group.uppercased())
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Text(current.displayName).font(.title2.bold())
                Text("Setup: \(current.setup)")
                    .font(.footnote.monospaced())
                    .multilineTextAlignment(.center)
                    .padding(.horizontal)
                    .foregroundStyle(.secondary)
            }

            if showAlg {
                Text(current.alg)
                    .font(.callout.monospaced())
                    .multilineTextAlignment(.center)
                    .padding(12)
                    .frame(maxWidth: .infinity)
                    .background(Color.mint.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal)
            }

            Spacer()

            TimelineView(.periodic(from: .now, by: 0.05)) { context in
                let elapsedMs: Double? = {
                    if running, let startedAt { return context.date.timeIntervalSince(startedAt) * 1_000 }
                    return lastDrillMs
                }()
                Text(formatSolveTime(elapsedMs))
                    .font(.system(size: 56, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(running ? .mint : .primary)
            }

            if let row {
                Text("\(row.solveCount) solves · \(row.drillCount) drills · avg \(formatSolveTime(row.avgMs)) · best \(formatSolveTime(row.bestMs))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            Spacer()

            Button {
                if running { stopTimer(record: true, for: current.id) }
                else { startTimer() }
            } label: {
                Text(running ? "Stop" : "Start drill")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(running ? .orange : .mint)
            .padding(.horizontal)

            HStack(spacing: 10) {
                Button(showAlg ? "Hide alg" : "Show alg") { showAlg.toggle() }
                    .buttonStyle(.bordered)
                let currentStatus = state.statuses[current.id] ?? .unseen
                Button(currentStatus == .learned ? "Mark learning" : "Mark learned") {
                    setStatus(currentStatus == .learned ? .learning : .learned, for: current.id)
                }
                .buttonStyle(.bordered)
                if drillPool.count > 1 {
                    Button("Next") {
                        stopTimer(record: false)
                        drillIndex = (drillIndex + 1) % drillPool.count
                        showAlg = false
                        lastDrillMs = nil
                    }
                    .buttonStyle(.bordered)
                }
            }
            .padding(.bottom)
        }
        .padding(.top)
    }

    private func subtitle(_ row: LastLayerCaseStats) -> String {
        if row.totalCount == 0 { return "Not seen yet" }
        var parts: [String] = []
        if row.solveCount > 0 { parts.append("\(row.solveCount) solve\(row.solveCount == 1 ? "" : "s")") }
        if row.drillCount > 0 { parts.append("\(row.drillCount) drill\(row.drillCount == 1 ? "" : "s")") }
        return parts.joined(separator: " · ")
    }

    private func statusColor(_ status: LastLayerStatus) -> Color {
        switch status {
        case .learned: .mint
        case .learning: .orange
        case .unseen: .gray.opacity(0.5)
        }
    }

    private func startDrill(_ pool: [LastLayerCase]) {
        guard !pool.isEmpty else { return }
        drillPool = pool.shuffled()
        drillIndex = 0
        showAlg = false
        lastDrillMs = nil
        running = false
        startedAt = nil
    }

    private func startTimer() {
        startedAt = Date()
        running = true
    }

    private func stopTimer(record: Bool, for caseId: String? = nil) {
        guard running, let startedAt else {
            running = false
            return
        }
        let elapsed = max(0, Date().timeIntervalSince(startedAt) * 1_000)
        running = false
        self.startedAt = nil
        lastDrillMs = elapsed
        if record, let caseId, elapsed > 0 {
            let obs = LastLayerObservation(caseId: caseId, durationMs: elapsed, date: Date(), source: .drill)
            state.drills.append(obs)
            onSave(state)
        }
    }

    private func setStatus(_ status: LastLayerStatus, for caseId: String) {
        state.statuses[caseId] = status
        onSave(state)
    }
}
