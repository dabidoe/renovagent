import AVFoundation
import JavaScriptCore
import RoomPlan
import SwiftUI

struct RoomScanError: LocalizedError, Decodable {
    let error: String
    var errorDescription: String? { error }
}

struct RoomScanGeometry: Decodable {
    struct Opening: Decodable {
        let kind: String
        let alongM: Double
        let widthM: Double
    }

    struct Wall: Decodable, Identifiable {
        let id: String
        let a: [Double]
        let b: [Double]
        let lengthM: Double
        let curved: Bool
        let openings: [Opening]
    }

    struct Summary: Codable {
        let floorAreaM2: Double?
        let perimeterM: Double?
        let ceilingHeightM: Double?
        let wallHeightRangeM: [Double]?
        let openings: [OpeningCount]
        let spaces: [String]

        struct OpeningCount: Codable {
            let kind: String
        }
    }

    let walls: [Wall]
    let floorStyles: [RoomFloorSwatch]
    let outline: [[Double]]?
    let summary: Summary

    @MainActor
    static func read(_ scan: Data) throws -> RoomScanGeometry {
        try RoomScanEngine.call("roomScanGeometry", input: scan)
    }

    static func length(_ metres: Double?) -> String {
        guard let metres else { return "Needs measurement" }
        let inches = Int((metres / 0.0254).rounded())
        return "\(inches / 12)′ \(inches % 12)″"
    }

    static func area(_ metres: Double?) -> String {
        guard let metres else { return "Needs measurement" }
        return (metres / (0.3048 * 0.3048)).formatted(.number.precision(.fractionLength(1))) + " sq ft"
    }
}

@MainActor
enum RoomScanEngine {
    private static var engine: JSContext?

    static func call<Result: Decodable>(_ function: String, input: Data) throws -> Result {
        if engine == nil,
           let url = Bundle.main.url(forResource: "room-scan", withExtension: "js"),
           let source = try? String(contentsOf: url, encoding: .utf8),
           let context = JSContext() {
            context.evaluateScript(source)
            engine = context
        }
        guard let json = String(data: input, encoding: .utf8),
              let output = engine?.objectForKeyedSubscript(function)?
                .call(withArguments: [json])?.toString()?.data(using: .utf8) else {
            throw RoomScanError(error: "The room measurement engine could not start.")
        }
        if let failure = try? JSONDecoder().decode(RoomScanError.self, from: output) { throw failure }
        return try JSONDecoder().decode(Result.self, from: output)
    }
}

struct SavedRoom: Codable, Identifiable {
    var schemaVersion = 1
    let id: UUID
    var name: String
    let capturedAt: Date
    var comparison: RoomComparison?
    var tapeChecks: RoomTapeChecks?
}

@MainActor
final class RoomScanStore: ObservableObject {
    @Published private(set) var rooms: [SavedRoom] = []
    @Published private(set) var loadError: String?
    private let root = URL.applicationSupportDirectory.appending(path: "RoomScans", directoryHint: .isDirectory)

    init() { reload() }

    private func folder(_ id: UUID) -> URL {
        root.appending(path: id.uuidString, directoryHint: .isDirectory)
    }

    func scanFile(_ room: SavedRoom) -> URL {
        folder(room.id).appending(path: "room-plan.json")
    }

    func reload() {
        do {
            guard FileManager.default.fileExists(atPath: root.path) else { return }
            let folders = try FileManager.default.contentsOfDirectory(
                at: root, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
            )
            let savedFolders = folders.filter { UUID(uuidString: $0.lastPathComponent) != nil }
            rooms = savedFolders.compactMap { path in
                guard let data = try? Data(contentsOf: path.appending(path: "room.json")),
                      let room = try? JSONDecoder().decode(SavedRoom.self, from: data),
                      room.schemaVersion == 1,
                      room.id.uuidString == path.lastPathComponent else { return nil }
                return room
            }.sorted { $0.capturedAt > $1.capturedAt }
            loadError = rooms.count == savedFolders.count ? nil : "Some saved rooms could not be opened."
        } catch {
            loadError = "Saved rooms are unavailable. Unlock the iPhone and try again."
        }
    }

    func update(_ room: SavedRoom) throws {
        guard let index = rooms.firstIndex(where: { $0.id == room.id }) else {
            throw RoomScanError(error: "This room is no longer available.")
        }
        try JSONEncoder().encode(room).write(
            to: folder(room.id).appending(path: "room.json"), options: [.atomic, .completeFileProtection]
        )
        rooms[index] = room
    }

    func save(name: String, scan: Data) throws -> SavedRoom {
        let room = SavedRoom(id: UUID(), name: name, capturedAt: Date())
        let temp = root.appending(path: ".\(room.id.uuidString)", directoryHint: .isDirectory)
        let manager = FileManager.default
        try manager.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: temp) }
        try scan.write(to: temp.appending(path: "room-plan.json"), options: [.atomic, .completeFileProtection])
        try JSONEncoder().encode(room).write(
            to: temp.appending(path: "room.json"), options: [.atomic, .completeFileProtection]
        )
        try manager.moveItem(at: temp, to: folder(room.id))
        rooms.insert(room, at: 0)
        return room
    }
}

struct RoomScanHome: View {
    @StateObject private var store = RoomScanStore()
    @State private var showingScan = false
    @State private var showingDrain = false
    @State private var cameraError: String?
    @State private var checkingCamera = false
    @State private var path: [UUID] = []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Measure a room").font(.largeTitle.bold())
                        Text("Walk the room to get a floor plan with measurements.")
                            .foregroundStyle(.secondary)
                        Button(action: start) {
                            Label("Scan a room", systemImage: "viewfinder")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color(red: 0.06, green: 0.36, blue: 0.31))
                        .foregroundStyle(.white)
                        .disabled(checkingCamera)
                    }
                    .padding(.vertical, 10)
                }
                Section("Saved rooms") {
                    ForEach(store.rooms) { room in
                        NavigationLink(value: room.id) {
                            Label(room.name, systemImage: "ruler")
                        }
                    }
                    if let error = store.loadError {
                        Text(error).foregroundStyle(.secondary)
                        Button("Reload saved rooms") { store.reload() }
                    } else if store.rooms.isEmpty {
                        Text("Your saved scans will appear here.").foregroundStyle(.secondary)
                    }
                }
                Section("Tools") {
                    Button("Drain survey") { showingDrain = true }
                }
            }
            .navigationTitle("RenovAgent")
            .navigationDestination(for: UUID.self) { id in
                if let room = store.rooms.first(where: { $0.id == id }) {
                    SavedRoomScreen(store: store, room: room, rescan: start)
                }
            }
        }
        .alert("Camera unavailable", isPresented: Binding(
            get: { cameraError != nil }, set: { if !$0 { cameraError = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(cameraError ?? "")
        }
        .sheet(isPresented: $showingDrain) {
            DrainSurveyView(close: { showingDrain = false })
                .interactiveDismissDisabled()
        }
        .fullScreenCover(isPresented: $showingScan) {
            NewRoomScan(store: store) { saved in
                showingScan = false
                if let saved { path.append(saved.id) }
            }
        }
    }

    private func start() {
        cameraError = nil
        guard RoomCaptureSession.isSupported else {
            cameraError = "Room scanning requires an iPhone with LiDAR."
            return
        }
        checkingCamera = true
        Task { @MainActor in
            defer { checkingCamera = false }
            let allowed: Bool
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: allowed = true
            case .notDetermined: allowed = await AVCaptureDevice.requestAccess(for: .video)
            default: allowed = false
            }
            if allowed {
                showingScan = true
            } else {
                cameraError = "Allow camera access for Renovagent Prototype in Settings to scan a room."
            }
        }
    }
}

@MainActor
final class RoomCamera: NSObject, ObservableObject, RoomCaptureViewDelegate {
    enum State {
        case holding, scanning, processing, captured(Data), failed(String)
    }

    @Published private(set) var state: State = .holding
    private weak var view: RoomCaptureView?

    func attach(_ camera: RoomCaptureView) {
        guard case .holding = state else { return }
        view = camera
        camera.delegate = self
        state = .scanning
        camera.captureSession.run(configuration: RoomCaptureSession.Configuration())
    }

    func finish() {
        guard case .scanning = state else { return }
        state = .processing
        view?.captureSession.stop()
    }

    func stop(_ message: String) {
        switch state {
        case .holding, .scanning, .processing:
            let wasScanning: Bool
            if case .scanning = state { wasScanning = true } else { wasScanning = false }
            state = .failed(message)
            view?.delegate = nil
            if wasScanning { view?.captureSession.stop() }
        case .captured, .failed:
            break
        }
    }

    nonisolated func captureView(shouldPresent roomDataForProcessing: CapturedRoomData, error: Error?) -> Bool {
        if let error {
            Task { @MainActor in self.stop(error.localizedDescription) }
            return false
        }
        return true
    }

    nonisolated func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
        Task { @MainActor in
            guard case .processing = self.state else { return }
            do {
                if let error { throw error }
                let data = try JSONEncoder().encode(processedResult)
                self.state = .captured(data)
            } catch {
                self.stop(error.localizedDescription)
            }
        }
    }

    override init() { super.init() }
    nonisolated required init?(coder: NSCoder) { return nil }
    nonisolated func encode(with coder: NSCoder) {}
}

private struct RoomCameraView: UIViewRepresentable {
    let camera: RoomCamera

    func makeUIView(context: Context) -> RoomCaptureView {
        let view = RoomCaptureView(frame: .zero)
        // A view that has just been made can report state after SwiftUI mounts it.
        Task { @MainActor [weak view] in
            if let view { camera.attach(view) }
        }
        return view
    }

    func updateUIView(_ view: RoomCaptureView, context: Context) {}
}

private struct NewRoomScan: View {
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var store: RoomScanStore
    let close: (SavedRoom?) -> Void
    @StateObject private var camera = RoomCamera()
    @State private var name = ""
    @State private var geometry: RoomScanGeometry?
    @State private var reviewError: String?
    @State private var saveError: String?

    var body: some View {
        NavigationStack {
            Group {
                switch camera.state {
                case .holding, .scanning, .processing:
                    RoomCameraView(camera: camera)
                        .ignoresSafeArea(.container, edges: .bottom)
                        .safeAreaInset(edge: .bottom) {
                            if case .processing = camera.state {
                                ProgressView("Processing scan…").padding().frame(maxWidth: .infinity)
                                    .background(.regularMaterial)
                            } else {
                                Button("Finish scan") { camera.finish() }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.large)
                                    .padding()
                            }
                        }
                case .captured(let data):
                    if let geometry {
                        Form {
                            RoomScanMeasurements(geometry: geometry)
                            Section("Save room") {
                                TextField("Room name", text: $name)
                                    .textInputAutocapitalization(.words)
                                Button("Save room") { save(data) }
                                if let saveError { Text(saveError).foregroundStyle(.red) }
                            }
                        }
                    } else if let reviewError {
                        ContentUnavailableView("Scan could not be read", systemImage: "exclamationmark.triangle",
                                               description: Text(reviewError + " Go back and try another scan."))
                    } else {
                        ProgressView("Reading measurements…").task {
                            do {
                                geometry = try RoomScanGeometry.read(data)
                            } catch {
                                reviewError = error.localizedDescription
                            }
                        }
                    }
                case .failed(let message):
                    ContentUnavailableView("Scan stopped", systemImage: "viewfinder",
                                           description: Text(message))
                }
            }
            .navigationTitle("Room scan")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        camera.stop("Scan canceled.")
                        close(nil)
                    }
                }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { camera.stop("The camera was interrupted. Start another scan when you’re ready.") }
        }
    }

    private func save(_ scan: Data) {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            close(try store.save(name: title.isEmpty ? "Room scan" : String(title.prefix(80)), scan: scan))
        } catch {
            saveError = "Could not save this scan. Try again before closing it."
        }
    }
}

struct SavedRoomScreen: View {
    @ObservedObject var store: RoomScanStore
    let room: SavedRoom
    let rescan: () -> Void
    @State private var result: Result<RoomScanGeometry, Error>?
    @State private var tape = RoomTapeChecks()
    @State private var tapeMessage: String?
    @FocusState private var editing: Bool

    var body: some View {
        Form {
            switch result {
            case .success(let geometry):
                Section {
                    NavigationLink("Try two looks") {
                        RoomLooksScreen(store: store, room: room, geometry: geometry)
                    }
                }
                RoomScanMeasurements(geometry: geometry)
                Section {
                    DisclosureGroup("Tape checks") {
                        Text("These optional values are used in both estimates. The original scan stays available.")
                            .font(.footnote).foregroundStyle(.secondary)
                        TextField("Floor area (sq ft)", text: $tape.area).keyboardType(.decimalPad).focused($editing)
                        TextField("Perimeter (ft)", text: $tape.perimeter).keyboardType(.decimalPad).focused($editing)
                        TextField("Ceiling height (ft)", text: $tape.height).keyboardType(.decimalPad).focused($editing)
                        Button("Save tape checks") { saveTapeChecks() }
                        if let tapeMessage { Text(tapeMessage).font(.footnote) }
                    }
                }
                Section {
                    ShareLink(item: store.scanFile(room), subject: Text(room.name)) {
                        Label("Share RoomPlan file", systemImage: "square.and.arrow.up")
                    }
                    Button("Scan another room", action: rescan)
                }
            case .failure(let error):
                Text(error.localizedDescription).foregroundStyle(.red)
            case nil: ProgressView("Opening scan…")
            }
        }
        .navigationTitle(room.name)
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editing = false }
            }
        }
        .task {
            tape = room.tapeChecks ?? RoomTapeChecks()
            result = Result { try RoomScanGeometry.read(Data(contentsOf: store.scanFile(room))) }
        }
    }

    private func saveTapeChecks() {
        for entry in [tape.area, tape.perimeter, tape.height] {
            let value = entry.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: ",", with: ".")
            if !value.isEmpty,
               (value.range(of: #"^\d+(?:\.\d+)?$"#, options: .regularExpression) == nil ||
                !(Double(value).map { (0...100_000).contains($0) && $0 > 0 } ?? false)) {
                tapeMessage = "Enter positive measurements or clear any field you haven’t checked."
                return
            }
        }
        var updated = store.rooms.first { $0.id == room.id } ?? room
        tape.recordedAt = Date()
        updated.tapeChecks = tape
        do {
            try store.update(updated)
            tapeMessage = "Tape checks saved."
        } catch {
            tapeMessage = "Could not save tape checks. Try again."
        }
    }
}

struct RoomScanMeasurements: View {
    let geometry: RoomScanGeometry

    var body: some View {
        Section {
            RoomScanDrawing(geometry: geometry)
                .frame(height: 240)
                .accessibilityHidden(true)
        } header: {
            Text("Scanned floor plan")
        }
        Section("Scan estimates") {
            LabeledContent("Floor area", value: RoomScanGeometry.area(geometry.summary.floorAreaM2))
            LabeledContent("Perimeter", value: RoomScanGeometry.length(geometry.summary.perimeterM))
            LabeledContent("Ceiling height", value: RoomScanGeometry.length(geometry.summary.ceilingHeightM))
            if geometry.summary.ceilingHeightM == nil,
               let range = geometry.summary.wallHeightRangeM, range.count == 2 {
                Text("Wall heights range from \(RoomScanGeometry.length(range[0])) to \(RoomScanGeometry.length(range[1])).")
                    .foregroundStyle(.secondary)
            }
            if geometry.summary.floorAreaM2 == nil {
                Text("Scan one room and include each wall to measure its floor area.")
                    .foregroundStyle(.secondary)
            }
            ForEach(Array(geometry.walls.enumerated()), id: \.element.id) { entry in
                LabeledContent("Wall \(entry.offset + 1)", value: entry.element.curved
                               ? "Curved · check on site" : RoomScanGeometry.length(entry.element.lengthM))
            }
            let doors = geometry.summary.openings.filter { $0.kind == "door" }.count
            let windows = geometry.summary.openings.filter { $0.kind == "window" }.count
            LabeledContent("Detected doors and windows", value: "\(doors) doors · \(windows) windows")
            Text("Check critical dimensions with a tape before ordering materials.")
                .foregroundStyle(.secondary)
        }
    }
}

struct RoomScanDrawing: View {
    let geometry: RoomScanGeometry
    var wallPaint: Color = .accentColor
    var floorPaint: Color = .accentColor.opacity(0.12)
    var boardWidthM: Double?

    var body: some View {
        Canvas { context, size in
            let points = geometry.walls.flatMap { [$0.a, $0.b] } + (geometry.outline ?? [])
            guard let x0 = points.map({ $0[0] }).min(), let x1 = points.map({ $0[0] }).max(),
                  let y0 = points.map({ $0[1] }).min(), let y1 = points.map({ $0[1] }).max() else { return }
            let scale = min(max(1, size.width - 44) / max(0.1, x1 - x0),
                            max(1, size.height - 44) / max(0.1, y1 - y0))
            func drawPoint(_ value: [Double]) -> CGPoint {
                CGPoint(x: size.width / 2 + (value[0] - (x0 + x1) / 2) * scale,
                        y: size.height / 2 + (value[1] - (y0 + y1) / 2) * scale)
            }
            if let outline = geometry.outline, let first = outline.first {
                let fill = Path { path in
                    path.move(to: drawPoint(first))
                    outline.dropFirst().forEach { path.addLine(to: drawPoint($0)) }
                    path.closeSubpath()
                }
                context.fill(fill, with: .color(floorPaint))
                if let boardWidthM {
                    var clipped = context
                    clipped.clip(to: fill)
                    let step = max(3, boardWidthM * scale)
                    let grain = Path { path in
                        for y in stride(from: 0.0, through: size.height, by: step) {
                            path.move(to: CGPoint(x: 0, y: y))
                            path.addLine(to: CGPoint(x: size.width, y: y))
                        }
                    }
                    clipped.stroke(grain, with: .color(.black.opacity(0.22)), lineWidth: 0.75)
                }
            }
            for (index, wall) in geometry.walls.enumerated() {
                let a = drawPoint(wall.a)
                let b = drawPoint(wall.b)
                let line = Path { $0.move(to: a); $0.addLine(to: b) }
                let dash: [CGFloat] = wall.curved ? [5, 4] : []
                context.stroke(line, with: .color(.primary.opacity(0.7)),
                               style: StrokeStyle(lineWidth: 7, dash: dash))
                context.stroke(line, with: .color(wallPaint),
                               style: StrokeStyle(lineWidth: 4, dash: dash))
                for opening in wall.openings where wall.lengthM > 0 {
                    func at(_ metres: Double) -> CGPoint {
                        let t = max(0, min(1, metres / wall.lengthM))
                        return CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
                    }
                    let mark = Path {
                        $0.move(to: at(opening.alongM - opening.widthM / 2))
                        $0.addLine(to: at(opening.alongM + opening.widthM / 2))
                    }
                    context.stroke(mark, with: .color(opening.kind == "window" ? .cyan : .orange), lineWidth: 7)
                }
                let middle = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
                let right = middle.x >= size.width / 2
                let below = middle.y >= size.height / 2
                let horizontal = abs(a.x - b.x) > abs(a.y - b.y)
                let label = CGPoint(x: middle.x + (horizontal ? 0 : (right ? 13 : -13)),
                                    y: middle.y + (horizontal ? (below ? 13 : -13) : 0))
                let caption = wall.curved ? "\(index + 1)" : "\(index + 1) · \(RoomScanGeometry.length(wall.lengthM))"
                context.draw(Text(caption).font(.caption2.monospacedDigit()).foregroundStyle(.primary),
                             at: label, anchor: horizontal ? .center : (right ? .leading : .trailing))
            }
        }
    }
}
