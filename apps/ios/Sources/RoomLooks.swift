import SwiftUI

struct RoomPrice: Codable, Equatable {
    var product = ""
    var coverage = ""
    var price = ""
    var supplier = ""
    var observedOn = Date()
    var needsReview = false

    var hasInput: Bool { [product, coverage, price, supplier].contains { !$0.isEmpty } }
}

struct RoomLook: Codable, Equatable {
    var name = ""
    var paint: PaintSwatch
    var floor: String
    var paintPrice = RoomPrice()
    var floorPrice = RoomPrice()
    var floorAllowance = ""
    var materials: RoomMaterialsSelection?
}

struct RoomComparison: Codable, Equatable {
    var a = RoomLook(paint: .alabaster, floor: "white-oak")
    var b = RoomLook(paint: .sage, floor: "walnut")
}

struct RoomTapeChecks: Codable {
    var area = ""
    var perimeter = ""
    var height = ""
    var recordedAt: Date?
}

enum PaintSwatch: String, CaseIterable, Codable, Identifiable {
    case alabaster, sage, warmGray, navy

    var id: Self { self }

    var name: String {
        switch self {
        case .alabaster: "Soft white"
        case .sage: "Sage green"
        case .warmGray: "Warm gray"
        case .navy: "Deep navy"
        }
    }

    var color: Color {
        switch self {
        case .alabaster: Color(red: 0.93, green: 0.91, blue: 0.87)
        case .sage: Color(red: 0.58, green: 0.61, blue: 0.53)
        case .warmGray: Color(red: 0.79, green: 0.75, blue: 0.70)
        case .navy: Color(red: 0.18, green: 0.24, blue: 0.31)
        }
    }
}

struct RoomFloorSwatch: Decodable, Identifiable {
    let id: String
    let label: String
    let tone: String
    let boardWidthIn: Double

    var color: Color {
        let hex = UInt32(tone.dropFirst(), radix: 16) ?? 0xBCA386
        return Color(red: Double((hex >> 16) & 255) / 255,
                     green: Double((hex >> 8) & 255) / 255,
                     blue: Double(hex & 255) / 255)
    }
}

private struct RoomEstimate: Decodable {
    struct Line: Decodable, Identifiable {
        let kind: String
        let quantity: Double?
        let basis: String
        let coverage: Double?
        let product: String
        let supplier: String
        let observedOn: String?
        let packs: Int?
        let unitPriceMinor: Int?
        let lineTotalMinor: Int?
        let reason: String?

        var id: String { kind }
        var title: String { kind == "paint" ? "Wall paint" : "Floor finish" }
    }

    let lines: [Line]
    let subtotalMinor: Int?
    let allowance: Double?

    var complete: Bool { lines.allSatisfy { $0.lineTotalMinor != nil } }

    @MainActor
    static func forLook(
        _ look: RoomLook, geometry: RoomScanGeometry, checks: RoomTapeChecks
    ) -> Result<RoomEstimate, Error> {
        struct Request: Encodable {
            let scan: RoomScanGeometry.Summary
            let checks: RoomTapeChecks
            let paint: RoomPrice
            let flooring: RoomPrice
            let floorAllowance: String
        }
        return Result {
            let encoder = JSONEncoder()
            let dateFormat = DateFormatter()
            dateFormat.locale = Locale(identifier: "en_US_POSIX")
            dateFormat.dateFormat = "yyyy-MM-dd"
            encoder.dateEncodingStrategy = .formatted(dateFormat)
            let request = Request(scan: geometry.summary, checks: checks, paint: look.paintPrice,
                                  flooring: look.floorPrice, floorAllowance: look.floorAllowance)
            return try RoomScanEngine.call("roomScanEstimate", input: encoder.encode(request))
        }
    }
}

struct RoomLooksScreen: View {
    @ObservedObject var store: RoomScanStore
    let room: SavedRoom
    let geometry: RoomScanGeometry
    @State private var comparison: RoomComparison
    @State private var tab = Tab.a
    @State private var saveMessage: String?
    @FocusState private var editing: Bool

    private enum Tab: String, CaseIterable {
        case a = "Look A", b = "Look B", compare = "Compare"
    }

    init(store: RoomScanStore, room: SavedRoom, geometry: RoomScanGeometry) {
        self.store = store
        self.room = room
        self.geometry = geometry
        _comparison = State(initialValue: room.comparison ?? RoomComparison())
    }

    private var savedRoom: SavedRoom { store.rooms.first { $0.id == room.id } ?? room }
    private var checks: RoomTapeChecks { savedRoom.tapeChecks ?? RoomTapeChecks() }

    var body: some View {
        let a = RoomEstimate.forLook(comparison.a, geometry: geometry, checks: checks)
        let b = RoomEstimate.forLook(comparison.b, geometry: geometry, checks: checks)
        Form {
            Section {
                Picker("Look", selection: $tab) {
                    ForEach(Tab.allCases, id: \.self) { Text($0.rawValue) }
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }
            switch tab {
            case .a: editor($comparison.a, side: .a, estimate: a)
            case .b: editor($comparison.b, side: .b, estimate: b)
            case .compare:
                Section {
                    comparisonCard(comparison.a, label: Tab.a.rawValue, estimate: a)
                    comparisonCard(comparison.b, label: Tab.b.rawValue, estimate: b)
                    Text(difference(a, b)).font(.footnote).foregroundStyle(.secondary)
                }
                Section("Look A estimate") { estimateRows(a) }
                Section("Look B estimate") { estimateRows(b) }
                Section("Estimate scope") { exclusions }
            }
            Section {
                Button("Save looks") {
                    var updated = savedRoom
                    updated.comparison = comparison
                    do {
                        try store.update(updated)
                        saveMessage = "Both looks saved on this iPhone."
                    } catch {
                        saveMessage = "The looks could not be saved. Try again before closing."
                    }
                }
                if let saveMessage { Text(saveMessage).font(.footnote) }
            }
        }
        .navigationTitle("Try two looks")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: comparison) { _, _ in saveMessage = nil }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editing = false }
            }
        }
    }

    @ViewBuilder
    private func editor(_ look: Binding<RoomLook>, side: Tab,
                        estimate: Result<RoomEstimate, Error>) -> some View {
        let draft = look.wrappedValue
        Section(side.rawValue) {
            drawing(draft, height: 220)
            TextField("Name this look (optional)", text: look.name).focused($editing)
            Picker("Wall paint", selection: look.paint) {
                ForEach(PaintSwatch.allCases) { swatch in
                    Label(swatch.name, systemImage: "paintbrush").tag(swatch)
                }
            }
            .onChange(of: draft.paint) { _, _ in
                look.paintPrice.needsReview.wrappedValue = draft.paintPrice.hasInput
                if var materials = draft.materials {
                    materials.paintOfferId = nil
                    look.materials.wrappedValue = materials
                }
                saveMessage = nil
            }
            Picker("Floor finish", selection: look.floor) {
                ForEach(geometry.floorStyles) { style in Text(style.label).tag(style.id) }
            }
            .onChange(of: draft.floor) { _, _ in
                look.floorPrice.needsReview.wrappedValue = draft.floorPrice.hasInput
                if var materials = draft.materials {
                    materials.floorOfferId = nil
                    look.materials.wrappedValue = materials
                }
                saveMessage = nil
            }
            if geometry.outline == nil {
                Text("This scan needs a closed floor outline to show a floor finish.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        Section {
            NavigationLink {
                RoomMaterialsScreen(look: draft, roomName: room.name, lookLabel: side.rawValue,
                                    geometry: geometry, checks: checks) { selection in
                    var updated = savedRoom
                    var edited = comparison
                    if side == .a { edited.a.materials = selection } else { edited.b.materials = selection }
                    updated.comparison = edited
                    try store.update(updated)
                    comparison = edited
                }
            } label: {
                Label("Find materials for this look", systemImage: "basket")
            }
        }
        Section("Priced materials") {
            estimateRows(estimate)
            exclusions
        }
        Section("Paint supplier price") {
            priceFields(look.paintPrice, coverageLabel: "Coverage per can (sq ft)")
        }
        Section("Floor supplier price") {
            priceFields(look.floorPrice, coverageLabel: "Coverage per carton (sq ft)")
            TextField("Extra flooring for cuts (%)", text: look.floorAllowance)
                .keyboardType(.decimalPad).focused($editing)
            Text("Leave the allowance blank to see the quantity before cuts and waste.")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func priceFields(_ entry: Binding<RoomPrice>, coverageLabel: String) -> some View {
        Group {
            TextField("Product or SKU", text: entry.product).focused($editing)
            TextField(coverageLabel, text: entry.coverage).keyboardType(.decimalPad).focused($editing)
            TextField("Price per pack (USD)", text: entry.price).keyboardType(.decimalPad).focused($editing)
            TextField("Supplier or quote reference", text: entry.supplier).focused($editing)
            DatePicker("Price observed", selection: entry.observedOn, in: ...Date(), displayedComponents: .date)
            if entry.needsReview.wrappedValue {
                Button("Use this price for the new finish") { entry.needsReview.wrappedValue = false }
            }
        }
    }

    private func drawing(_ look: RoomLook, height: CGFloat) -> some View {
        let floor = geometry.floorStyles.first { $0.id == look.floor }
        return RoomScanDrawing(geometry: geometry, wallPaint: look.paint.color,
                               floorPaint: floor?.color ?? .secondary.opacity(0.15),
                               boardWidthM: floor.map { $0.boardWidthIn * 0.0254 })
            .frame(height: height)
            .accessibilityHidden(true)
    }

    private func comparisonCard(_ look: RoomLook, label: String,
                                estimate: Result<RoomEstimate, Error>) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            let customName = look.name.trimmingCharacters(in: .whitespacesAndNewlines)
            Text(customName.isEmpty ? label : "\(label) · \(customName)").font(.headline)
            let floor = geometry.floorStyles.first { $0.id == look.floor }?.label ?? "Floor finish"
            Text("\(look.paint.name) walls · \(floor) floor").font(.subheadline)
            drawing(look, height: 140)
            if let price = try? estimate.get() {
                let subtotal = price.subtotalMinor.map(money) ?? "—"
                let label = price.complete ? "Priced materials" : "Partial subtotal"
                Text("\(label) · \(subtotal)").font(.subheadline.bold())
            } else {
                Text("Estimate needs review").font(.subheadline)
            }
        }
    }

    @ViewBuilder
    private func estimateRows(_ result: Result<RoomEstimate, Error>) -> some View {
        switch result {
        case .success(let estimate):
            ForEach(estimate.lines) { line in
                VStack(alignment: .leading, spacing: 4) {
                    LabeledContent(line.title, value: line.lineTotalMinor.map(money) ?? "Unpriced")
                    if !line.product.isEmpty { Text(line.product).font(.subheadline) }
                    if let quantity = line.quantity {
                        Text("Coverage needed: \(quantity.formatted()) sq ft").font(.footnote)
                    }
                    if let packs = line.packs, let coverage = line.coverage {
                        let price = line.unitPriceMinor.map { " × " + money($0) } ?? ""
                        let unit = line.kind == "paint" ? "can" : "carton"
                        let count = packs == 1 ? unit : unit + "s"
                        Text("\(packs) \(count)\(price) · \(coverage.formatted()) sq ft per \(unit)")
                            .font(.footnote)
                    }
                    if line.lineTotalMinor != nil, let date = line.observedOn {
                        Text("\(line.supplier) · \(date)").font(.caption).foregroundStyle(.secondary)
                    }
                    if let reason = line.reason { Text(reason).font(.footnote).foregroundStyle(.secondary) }
                    Text(line.basis).font(.caption).foregroundStyle(.secondary)
                }
            }
            LabeledContent("Priced materials subtotal", value: estimate.subtotalMinor.map(money) ?? "—")
                .font(.subheadline.bold())
        case .failure(let error):
            Text(error.localizedDescription).font(.footnote).foregroundStyle(.secondary)
        }
    }

    private var exclusions: some View {
        Text("Paint and floor finish only. Prep, underlay, trim, transitions, labor, tax, and delivery are separate.")
            .font(.footnote).foregroundStyle(.secondary)
    }

    private func difference(_ a: Result<RoomEstimate, Error>, _ b: Result<RoomEstimate, Error>) -> String {
        guard let a = try? a.get(), let b = try? b.get(),
              a.complete, b.complete, let aTotal = a.subtotalMinor, let bTotal = b.subtotalMinor else {
            return "Price both materials in each look to compare totals."
        }
        guard a.allowance == b.allowance else {
            return "Use the same flooring allowance for both looks to compare totals."
        }
        if aTotal == bTotal { return "Both looks have the same priced materials subtotal." }
        let higher = aTotal > bTotal ? "Look A" : "Look B"
        return "\(higher) is \(money(abs(aTotal - bTotal))) more for priced materials."
    }

    private func money(_ cents: Int) -> String {
        (Double(cents) / 100).formatted(.currency(code: "USD"))
    }
}
