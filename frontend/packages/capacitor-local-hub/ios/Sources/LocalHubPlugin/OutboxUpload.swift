import Foundation

// Background upload of queued location fixes, iOS half; the Android twin is
// `android/.../localhub/upload/`. Keep the two in step. This file is Foundation-only (it is
// type-checked and exercised on Linux with a harness porting the Android tests); the iOS wiring
// is in OutboxBackgroundUpload.swift. UNCOMPILED by Xcode as written (2026-10-30).

// MARK: - Owner stamp

/// `outboxOwnerStamp()` from `@ci/common`'s `outbox.ts`, ported: the appliance origin plus a
/// fingerprint of the API key, which every queued row is stamped with at enqueue. A row is sent
/// only when its stamp equals this value for the key and origin it is about to go out with -- the
/// rule the web flusher applies -- so a fix queued under one account never goes out under another's
/// key. Must agree bit for bit with the TypeScript; the harness pins fixtures computed by it.
enum OutboxOwnerStamp {
    static func of(origin: String, apiKey: String) -> String {
        "\(origin.isEmpty ? "same-origin" : origin) \(fingerprint("\(origin)\n\(apiKey)"))"
    }

    /// cyrb53 over UTF-16 code units, as JavaScript's `charCodeAt` sees the string. `&*` on
    /// `UInt32` keeps the low 32 bits exactly as `Math.imul` does, and `>>` on `UInt32` is `>>>`.
    static func fingerprint(_ value: String) -> String {
        var h1: UInt32 = 0xdeadbeef
        var h2: UInt32 = 0x41c6ce57
        for unit in value.utf16 {
            let code = UInt32(unit)
            h1 = (h1 ^ code) &* 2_654_435_761
            h2 = (h2 ^ code) &* 1_597_334_677
        }
        h1 = (h1 ^ (h1 >> 16)) &* 2_246_822_507
        h1 ^= (h2 ^ (h2 >> 13)) &* 3_266_489_909
        h2 = (h2 ^ (h2 >> 16)) &* 2_246_822_507
        h2 ^= (h1 ^ (h1 >> 13)) &* 3_266_489_909
        let combined = (UInt64(h2 & 0x1f_ffff) << 32) + UInt64(h1)
        let hex = String(combined, radix: 16)
        return String(repeating: "0", count: max(0, 14 - hex.count)) + hex
    }
}

// MARK: - Uploader

/// The outbox as the uploader needs it; `OutboxStore` conforms (OutboxBackgroundUpload.swift).
protocol UploadOutbox: AnyObject {
    func list(status: String?, limit: Int?, afterSeq: Int64) throws -> [OutboxItem]
    func item(id: String) throws -> OutboxItem?
    func deleteMany(ids: [String]) throws -> Int
    func recordFailedAttempt(id: String, error: String, permanent: Bool) throws -> OutboxItem?
}

/// One HTTP exchange with the appliance. `status` is nil when no response arrived at all.
struct UploadResponse: Equatable {
    let status: Int?
    let error: String?
    var body: Data?

    var ok: Bool { status.map { (200...299).contains($0) } ?? false }
}

protocol UploadTransport {
    func postJSON(url: String, apiKey: String, body: String) async -> UploadResponse
}

/// Whether the appliance still owes processing for rows that were uploaded. Persisted, because
/// the process that uploaded them can be suspended before the finish call goes out.
protocol IngestFinishDebt: AnyObject {
    var isOwed: Bool { get set }
}

/// Sends the positions waiting in the outbox to the appliance without the app being open. The
/// same contract as the web flusher (`flushOutbox` in `@ci/common`'s `outboxFlush.ts`), narrowed
/// to the one kind native code produces: only rows stamped for the session being sent under; a
/// row leaves the queue only after the appliance accepted it; a 4xx waiting cannot fix parks it in
/// `needs_attention`; anything transient ends the run without spending the row's attempts (a phone
/// is often out of reach of its appliance); then `POST /api/v1/ingest/finish`, because
/// `/api/v1/positions` stores rows unprocessed and leaves asking for that to the client.
final class OutboxUploader {
    enum Outcome: Equatable {
        /// Everything sendable went out (possibly nothing), and no processing is owed.
        case done(sent: Int)
        /// The appliance could not be reached or was unwell; try again later.
        case retryLater(sent: Int, reason: String)
    }

    static let positionsPath = "/api/v1/positions"
    static let ingestFinishPath = "/api/v1/ingest/finish"
    /// `POSITION_FINISH_STAGES` in `outboxFlush.ts`, in the appliance's canonical order.
    static let finishStages = ["reverse_position", "estimate_locations"]
    /// `RETRYABLE_CLIENT_STATUSES` in `outboxFlush.ts`; 409 added for a finish already running.
    private static let retryableClientStatuses: Set<Int> = [401, 403, 408, 409, 425, 429]
    private static let pageSize = 500
    /// `POSITION_BATCH_SIZE` in `outboxFlush.ts`.
    private static let batchSize = 100
    /// `MAX_REFUSED_IN_A_ROW` in `outboxFlush.ts`.
    private static let maxRefusedInARow = 3

    private let outbox: UploadOutbox
    private let transport: UploadTransport
    private let finishDebt: IngestFinishDebt
    private let kind: String
    private var sent = 0
    private var refusedInARow = 0

    init(outbox: UploadOutbox, transport: UploadTransport, finishDebt: IngestFinishDebt, kind: String = "positions") {
        self.outbox = outbox
        self.transport = transport
        self.finishDebt = finishDebt
        self.kind = kind
    }

    /// A 4xx outside the retryable set; no response at all is transient.
    static func isPermanent(_ status: Int?) -> Bool {
        guard let status = status else { return false }
        return (400...499).contains(status) && !retryableClientStatuses.contains(status)
    }

    func drain(origin: String, apiKey: String) async throws -> Outcome {
        var trimmed = origin
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        let base = trimmed
        let stamp = OutboxOwnerStamp.of(origin: base, apiKey: apiKey)
        sent = 0
        refusedInARow = 0
        let send: (String) async -> UploadResponse = { [transport] body in
            await transport.postJSON(url: base + Self.positionsPath, apiKey: apiKey, body: body)
        }

        // A page at a time, oldest first, until a page comes back empty. New fixes get a higher
        // seq, so ones the tracker queues while this runs are picked up by a later page.
        var after: Int64 = 0
        while true {
            let page = try outbox.list(status: "pending", limit: Self.pageSize, afterSeq: after)
            guard let last = page.last else {
                break
            }
            after = last.seq
            let mine = page.filter { $0.kind == kind && $0.owner == stamp }
            for start in stride(from: 0, to: mine.count, by: Self.batchSize) {
                let chunk = mine[start..<min(start + Self.batchSize, mine.count)]
                let rows = try chunk.compactMap { item -> Row? in
                    guard let payload = try outbox.item(id: item.id)?.payload else { return nil }
                    return Row(id: item.id, payload: payload)
                }
                if let reason = try await sendBatch(rows, send) {
                    return .retryLater(sent: sent, reason: reason)
                }
            }
        }

        if finishDebt.isOwed {
            let body = String(
                data: try JSONSerialization.data(withJSONObject: ["stages": Self.finishStages]),
                encoding: .utf8
            ) ?? "{}"
            let response = await transport.postJSON(url: base + Self.ingestFinishPath, apiKey: apiKey, body: body)
            if response.ok || Self.isPermanent(response.status) {
                // A permanent refusal will not change by asking again; the rows are stored either way.
                finishDebt.isOwed = false
            } else {
                return .retryLater(sent: sent, reason: "ingest finish: \(Self.describe(response))")
            }
        }
        return .done(sent: sent)
    }

    private struct Row {
        let id: String
        let payload: String
    }

    /// Sends `rows` as one request and settles each. Returns why the drain should stop, or nil to
    /// carry on. The twin of `sendBatch` in Android's `OutboxUploader.kt`, which says why: the
    /// appliance answers 201 even for what it refused, listed in `rejected`, and one bad record
    /// can fail a whole batch, so refused rows go again on their own.
    private func sendBatch(_ rows: [Row], _ send: (String) async -> UploadResponse) async throws -> String? {
        guard let first = rows.first else { return nil }
        let single = rows.count == 1
        // Which row each record came from, to read `rejected` back by record index.
        var rowOfRecord: [Int] = []
        let body: String
        if single {
            body = first.payload
        } else if let merged = Self.merge(rows, &rowOfRecord) {
            body = merged
        } else {
            return try await sendEach(rows, send)
        }
        let response = await send(body)
        guard response.ok else {
            guard Self.isPermanent(response.status) else { return Self.describe(response) }
            if !single {
                return try await sendEach(rows, send)
            }
            _ = try outbox.recordFailedAttempt(id: first.id, error: Self.describe(response), permanent: true)
            return nil
        }

        let rejections = Self.rejections(response.body)
        var refused = Set<Int>()
        for rejection in rejections {
            if !single && rowOfRecord.indices.contains(rejection.index) {
                refused.insert(rowOfRecord[rejection.index])
            } else {
                // The only row, or a refusal that names none of ours and could be any: keep them all.
                refused.formUnion(rows.indices)
            }
        }
        let accepted = rows.indices.filter { !refused.contains($0) }.map { rows[$0].id }
        if !accepted.isEmpty {
            // Debt first, so it survives being suspended between the two writes.
            finishDebt.isOwed = true
            _ = try outbox.deleteMany(ids: accepted)
            sent += accepted.count
            refusedInARow = 0
        }
        guard let reason = rejections.first?.reason, !refused.isEmpty else { return nil }
        if !single {
            return try await sendEach(refused.sorted().map { rows[$0] }, send)
        }
        // Not permanent: the appliance also refuses this way while its database is away. Then
        // every row would be, so a few in a row end the drain before they all lose an attempt.
        _ = try outbox.recordFailedAttempt(id: first.id, error: reason, permanent: false)
        refusedInARow += 1
        return refusedInARow >= Self.maxRefusedInARow ? "refused: \(reason)" : nil
    }

    private func sendEach(_ rows: [Row], _ send: (String) async -> UploadResponse) async throws -> String? {
        for row in rows {
            if let reason = try await sendBatch([row], send) {
                return reason
            }
        }
        return nil
    }

    /// One envelope holding every row's records, or nil when a payload is not such an envelope.
    private static func merge(_ rows: [Row], _ rowOfRecord: inout [Int]) -> String? {
        var merged: [Any] = []
        for (index, row) in rows.enumerated() {
            guard let object = try? JSONSerialization.jsonObject(with: Data(row.payload.utf8)),
                  let records = (object as? [String: Any])?["records"] as? [Any] else {
                return nil
            }
            merged.append(contentsOf: records)
            rowOfRecord.append(contentsOf: records.map { _ in index })
        }
        guard let data = try? JSONSerialization.data(withJSONObject: ["records": merged]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// `rejected` from the appliance's answer.
    private static func rejections(_ body: Data?) -> [(index: Int, reason: String)] {
        guard let body = body,
              let object = try? JSONSerialization.jsonObject(with: body),
              let rejected = (object as? [String: Any])?["rejected"] as? [[String: Any]] else {
            return []
        }
        return rejected.map { (($0["index"] as? Int) ?? -1, ($0["reason"] as? String) ?? "refused by Memory") }
    }

    private static func describe(_ response: UploadResponse) -> String {
        response.error ?? "HTTP \(response.status.map(String.init) ?? "?")"
    }
}
