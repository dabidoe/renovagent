import SwiftUI

enum RoomFloorType: String, CaseIterable, Codable, Identifiable {
    case either
    case vinyl = "vinyl-plank"
    case hardwood = "engineered-hardwood"

    var id: Self { self }

    var label: String {
        switch self {
        case .either: "Vinyl or engineered wood"
        case .vinyl: "Vinyl plank"
        case .hardwood: "Engineered wood"
        }
    }
}

struct RoomMaterialsSelection: Codable, Equatable {
    var floorType: RoomFloorType = .either
    var paintOfferId: String?
    var floorOfferId: String?
}

struct RoomMaterialCatalog: Decodable {
    struct Group: Decodable {
        struct Offer: Decodable, Identifiable {
            let id: String
            let sku: String
            let name: String
            let retailer: String
            let storeName: String?
            let url: URL
            let category: String
            let sheen: String?
            let packCoverage: Double
            let packs: Int?
            let packPriceMinor: Int
            let lineTotalMinor: Int?
            let observedAt: String
            let note: String?
            let minimum: Double?
            let nameMatches: Bool

            var unit: String { category == "interior-paint" ? "can" : "carton" }

            var packCount: String {
                guard let packs else { return "Pack count needs measurements" }
                return "\(packs) \(packs == 1 ? unit : unit + "s")"
            }
        }

        let quantity: Double?
        let basis: String
        let options: [Offer]
        let proposedOfferId: String?

        func offer(_ id: String?) -> Offer? { options.first { $0.id == id } }
    }

    let paint: Group
    let floor: Group

    @MainActor
    static func open(
        look: RoomLook,
        geometry: RoomScanGeometry,
        checks: RoomTapeChecks,
        floorType: RoomFloorType
    ) throws -> RoomMaterialCatalog {
        struct Request: Encodable {
            let scan: RoomScanGeometry.Summary
            let checks: CheckValues
            let paintTone: String
            let floorStyle: String
            let floorType: RoomFloorType
            let floorAllowance: String
        }
        struct CheckValues: Encodable {
            let area: String
            let perimeter: String
            let height: String
        }
        let request = Request(scan: geometry.summary,
                              checks: CheckValues(area: checks.area, perimeter: checks.perimeter, height: checks.height),
                              paintTone: look.paint.rawValue, floorStyle: look.floor,
                              floorType: floorType, floorAllowance: look.floorAllowance)
        return try RoomScanEngine.call("roomMaterialsForLook", input: JSONEncoder().encode(request))
    }
}

struct RoomMaterialsScreen: View {
    let look: RoomLook
    let roomName: String
    let lookLabel: String
    let geometry: RoomScanGeometry
    let checks: RoomTapeChecks
    let save: (RoomMaterialsSelection) throws -> Void

    @State private var selection: RoomMaterialsSelection
    @State private var needsProposals: Bool
    @State private var result: Result<RoomMaterialCatalog, Error>?
    @State private var message: String?

    init(look: RoomLook, roomName: String, lookLabel: String, geometry: RoomScanGeometry,
         checks: RoomTapeChecks, save: @escaping (RoomMaterialsSelection) throws -> Void) {
        self.look = look
        self.roomName = roomName
        self.lookLabel = lookLabel
        self.geometry = geometry
        self.checks = checks
        self.save = save
        _selection = State(initialValue: look.materials ?? RoomMaterialsSelection())
        _needsProposals = State(initialValue: look.materials == nil)
    }

    private var floorName: String {
        geometry.floorStyles.first { $0.id == look.floor }?.label ?? "Selected floor finish"
    }

    var body: some View {
        Form {
            Section {
                Text("\(roomName) · \(lookLabel)").font(.headline)
                Text("\(look.paint.name) walls · \(floorName) floor").font(.subheadline)
                Text("Prices come from the catalog saved in this app. Confirm the color, stock, and current price with the supplier.")
                    .font(.footnote).foregroundStyle(.secondary)
                Picker("Floor material", selection: $selection.floorType) {
                    ForEach(RoomFloorType.allCases) { Text($0.label).tag($0) }
                }
            }
            switch result {
            case .success(let catalog):
                let paint = catalog.paint.offer(selection.paintOfferId)
                let floor = catalog.floor.offer(selection.floorOfferId)
                material("Wall paint", group: catalog.paint, selected: $selection.paintOfferId,
                         hint: "Confirm the tint and base for \(look.paint.name). This SKU and price are for the variant in the listing.")
                material("Floor finish", group: catalog.floor, selected: $selection.floorOfferId,
                         hint: "Compare a sample with \(floorName) before ordering.")
                Section("Review") {
                    let selectedPrices = [paint?.lineTotalMinor, floor?.lineTotalMinor].compactMap { $0 }
                    LabeledContent("Priced materials subtotal",
                                   value: selectedPrices.isEmpty ? "—" : money(selectedPrices.reduce(0, +)))
                    if paint?.lineTotalMinor == nil { Text("Wall paint still unpriced.") }
                    if floor?.lineTotalMinor == nil { Text("Floor finish still unpriced.") }
                    Text("Prep, primer, underlay, trim, transitions, labor, delivery, and tax are separate.")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button("Save buy list") {
                        do {
                            try save(selection)
                            message = "Buy list saved to \(lookLabel)."
                        } catch {
                            message = "The buy list could not be saved. Try again."
                        }
                    }
                    if paint != nil || floor != nil {
                        ShareLink(item: shoppingText(paint: paint, floor: floor)) {
                            Label("Share buy list", systemImage: "square.and.arrow.up")
                        }
                    }
                    if let message { Text(message).font(.footnote) }
                }
            case .failure(let error):
                Section { Text(error.localizedDescription).foregroundStyle(.secondary) }
            case nil:
                ProgressView("Checking saved catalog…")
            }
        }
        .navigationTitle("Buy list")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: selection) { _, _ in message = nil }
        .task(id: selection.floorType) { load() }
    }

    private func load() {
        result = Result {
            let catalog = try RoomMaterialCatalog.open(look: look, geometry: geometry, checks: checks,
                                                       floorType: selection.floorType)
            if needsProposals {
                selection.paintOfferId = catalog.paint.proposedOfferId
                selection.floorOfferId = catalog.floor.proposedOfferId
                needsProposals = false
            }
            if catalog.floor.offer(selection.floorOfferId) == nil { selection.floorOfferId = nil }
            return catalog
        }
    }

    @ViewBuilder
    private func material(_ title: String, group: RoomMaterialCatalog.Group,
                          selected: Binding<String?>, hint: String) -> some View {
        Section(title) {
            if let offer = group.offer(selected.wrappedValue) {
                offerDetails(offer)
                Text(hint).font(.footnote).foregroundStyle(.secondary)
                Link(destination: offer.url) {
                    Label("Open product at \(offer.retailer)", systemImage: "arrow.up.right")
                }
            } else {
                Text(group.options.isEmpty ? "No priced SKU in the saved catalog for this material."
                     : "Choose a SKU below to include it in the buy list.")
                    .foregroundStyle(.secondary)
                if group.proposedOfferId == nil && !group.options.isEmpty {
                    Text("The catalog has no close name match for this finish. Review the alternatives.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if let quantity = group.quantity {
                LabeledContent("Coverage needed", value: "\(quantity.formatted()) sq ft")
            }
            Text(group.basis).font(.footnote).foregroundStyle(.secondary)
            if !group.options.isEmpty {
                DisclosureGroup(selected.wrappedValue == nil ? "Choose a product" : "Change product") {
                    ForEach(group.options) { offer in
                        Button {
                            selected.wrappedValue = offer.id
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(offer.name).font(.subheadline)
                                Text("\(offer.retailer) · SKU \(offer.sku)").font(.caption)
                                Text(offer.lineTotalMinor.map(money) ?? money(offer.packPriceMinor) + " per " + offer.unit)
                                    .font(.caption)
                                if offer.nameMatches {
                                    Text("Related finish in the catalog").font(.caption)
                                }
                            }
                            .foregroundStyle(.primary)
                        }
                    }
                    if selected.wrappedValue != nil {
                        Button("Remove from buy list") { selected.wrappedValue = nil }
                    }
                }
            }
        }
    }

    private func offerDetails(_ offer: RoomMaterialCatalog.Group.Offer) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(offer.name).font(.headline)
            Text("\(offer.retailer) · SKU \(offer.sku)").font(.subheadline)
            if let location = offer.storeName { Text(location).font(.caption) }
            if let sheen = offer.sheen { Text("Sheen · \(sheen)").font(.caption) }
            Text("\(offer.packCount) · \(offer.packCoverage.formatted()) sq ft per \(offer.unit)")
                .font(.subheadline)
            Text("\(money(offer.packPriceMinor)) per \(offer.unit) · observed \(offer.observedAt)")
                .font(.subheadline)
            LabeledContent("Line total", value: offer.lineTotalMinor.map(money) ?? "Unpriced")
            if let minimum = offer.minimum {
                Text("Seller minimum in this observation: \(minimum.formatted()) sq ft.")
                    .font(.footnote)
            }
            if let note = offer.note {
                DisclosureGroup("Price source notes") { Text(note).font(.footnote).textSelection(.enabled) }
            }
        }
        .textSelection(.enabled)
    }

    private func shoppingText(paint: RoomMaterialCatalog.Group.Offer?,
                              floor: RoomMaterialCatalog.Group.Offer?) -> String {
        var lines = ["\(roomName) · \(lookLabel)", "\(look.paint.name) walls · \(floorName) floor", ""]
        for (name, offer) in [("Wall paint", paint), ("Floor finish", floor)] {
            guard let offer else {
                lines += ["\(name) — unpriced", ""]
                continue
            }
            lines += ["\(name) — \(offer.name)", "\(offer.retailer) · SKU \(offer.sku)",
                      "\(offer.packCount) · \(money(offer.packPriceMinor)) per \(offer.unit) · observed \(offer.observedAt)",
                      "Line total: \(offer.lineTotalMinor.map(money) ?? "Unpriced")", offer.url.absoluteString, ""]
        }
        let totals = [paint?.lineTotalMinor, floor?.lineTotalMinor].compactMap { $0 }
        if !totals.isEmpty { lines.append("Priced materials subtotal: \(money(totals.reduce(0, +)))") }
        lines.append("Confirm tint, current price, and stock. Prep, installation, delivery, and tax are separate.")
        return lines.joined(separator: "\n")
    }

    private func money(_ cents: Int) -> String {
        (Double(cents) / 100).formatted(.currency(code: "USD"))
    }
}
