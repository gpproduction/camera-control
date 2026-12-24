import Foundation
import Security

// Production chat with Backstage, the church's production dashboard on the NAS.
//
// Backstage keeps the messages. Camera Control listens on Backstage's WebSocket
// (ws://<backstage>/ws?topics=chat, so it is sent chat updates only) and sends with
// POST /api/chat and POST /api/chat/<id>/ack, carrying the chat key in an "x-chat-key"
// header. The key comes from Backstage (Admin, Production chat) and is kept in this
// Mac's Keychain, never in the setup file.

/// One chat message, as Backstage sends it.
public struct ChatMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    /// When it was sent, in milliseconds since 1970 (as Backstage keeps it).
    public var at: Double
    public var from: String
    /// "all", or the station it's for.
    public var to: String
    public var text: String
    /// Sent with a cue button in an earlier version (shown in bold). New messages are always typed.
    public var cue: Bool
    /// The service item that was live when it was sent, if any.
    public var item: String?
    /// Who said "Got it", and when (milliseconds since 1970).
    public var acks: [String: Double]

    public init(id: String, at: Double, from: String, to: String, text: String, cue: Bool = false, item: String? = nil, acks: [String: Double] = [:]) {
        self.id = id; self.at = at; self.from = from; self.to = to; self.text = text; self.cue = cue; self.item = item; self.acks = acks
    }

    private enum Keys: String, CodingKey { case id, at, from, to, text, cue, item, acks }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        at = try c.decodeIfPresent(Double.self, forKey: .at) ?? 0
        from = try c.decodeIfPresent(String.self, forKey: .from) ?? ""
        to = try c.decodeIfPresent(String.self, forKey: .to) ?? "all"
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        cue = try c.decodeIfPresent(Bool.self, forKey: .cue) ?? false
        item = try c.decodeIfPresent(String.self, forKey: .item)
        acks = try c.decodeIfPresent([String: Double].self, forKey: .acks) ?? [:]
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id); try c.encode(at, forKey: .at); try c.encode(from, forKey: .from)
        try c.encode(to, forKey: .to); try c.encode(text, forKey: .text); try c.encode(cue, forKey: .cue)
        try c.encodeIfPresent(item, forKey: .item); try c.encode(acks, forKey: .acks)
    }

    public var date: Date { Date(timeIntervalSince1970: at / 1000) }
    /// Sent to this station (or to everyone) by someone else.
    public func isFor(_ station: String) -> Bool { from != station && (to == "all" || to == station) }
    /// For this station and it hasn't said "Got it" yet.
    public func needsAnswer(from station: String) -> Bool { isFor(station) && acks[station] == nil }
    /// Between two other stations: shown dimmed.
    public func isBetweenOthers(_ station: String) -> Bool { from != station && to != "all" && to != station }
    /// The stations that said "Got it", earliest first.
    public var ackedBy: [String] { acks.sorted { $0.value < $1.value }.map(\.key) }
}

/// What Backstage's chat looks like right now.
public struct ChatState: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var stations: [String]
    /// Newest first: the last few hours, at most 60.
    public var messages: [ChatMessage]

    public init(enabled: Bool = false, stations: [String] = [], messages: [ChatMessage] = []) {
        self.enabled = enabled; self.stations = stations; self.messages = messages
    }

    private enum Keys: String, CodingKey { case enabled, stations, messages }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        stations = try c.decodeIfPresent([String].self, forKey: .stations) ?? []
        // One message Backstage sends in a shape this version doesn't know is skipped, not the lot.
        messages = (try? c.decodeIfPresent([Lenient<ChatMessage>].self, forKey: .messages))?.compactMap(\.value) ?? []
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(enabled, forKey: .enabled); try c.encode(stations, forKey: .stations)
        try c.encode(messages, forKey: .messages)
    }

    /// Messages for this station that it hasn't answered, newest first.
    public func unanswered(for station: String) -> [ChatMessage] { messages.filter { $0.needsAnswer(from: station) } }
    /// Where this station can send: everyone, then each other station.
    public func targets(for station: String) -> [String] { ["all"] + stations.filter { $0 != station } }

    /// Messages for this station that weren't in `earlier`, newest first: the ones to pop up.
    public func arrivals(after earlier: ChatState, for station: String) -> [ChatMessage] {
        let known = Set(earlier.messages.map(\.id))
        return messages.filter { $0.isFor(station) && !known.contains($0.id) }
    }

    /// The messages as a conversation, oldest first, laid out like Backstage's other screens:
    /// a time above a message sent more than 10 minutes after the one before it, and no name
    /// over a message from the same sender to the same place within 3 minutes of their last.
    public var thread: [ChatThreadRow] {
        var rows: [ChatThreadRow] = []
        var prev: ChatMessage?
        for m in messages.sorted(by: { $0.at < $1.at }) {
            let stamp = prev.map { m.at - $0.at > 10 * 60_000 } ?? true
            let run = !stamp && prev.map { $0.from == m.from && $0.to == m.to && m.at - $0.at < 3 * 60_000 } == true
            rows.append(ChatThreadRow(message: m, stamp: stamp, run: run))
            prev = m
        }
        return rows
    }
}

/// One message in the conversation, with how it sits under the one before it.
public struct ChatThreadRow: Identifiable, Equatable, Sendable {
    public var message: ChatMessage
    /// Show the time above it.
    public var stamp: Bool
    /// Same sender and recipient as the message above, soon after: no name over it.
    public var run: Bool
    public var id: String { message.id }
}

private struct Lenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// Addresses and frames: everything about talking to Backstage that doesn't need the network.
public enum BackstageChatWire {
    /// "192.168.1.100:8080", "http://192.168.1.100:8080/" or "https://backstage.example" → the base
    /// address. Nil when it can't be one.
    public static func baseURL(_ address: String) -> URL? {
        var s = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains(" ") else { return nil }
        if !s.contains("://") { s = "http://" + s }
        guard var c = URLComponents(string: s), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = c.host, !host.isEmpty else { return nil }
        c.scheme = scheme
        c.path = ""; c.query = nil; c.fragment = nil; c.user = nil; c.password = nil
        return c.url
    }

    /// Backstage's screens WebSocket, asking for chat updates only.
    public static func socketURL(_ base: URL) -> URL? {
        guard var c = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        c.scheme = c.scheme == "https" ? "wss" : "ws"
        c.path = "/ws"
        c.queryItems = [URLQueryItem(name: "topics", value: "chat")]
        return c.url
    }

    /// Reads one WebSocket frame from Backstage. Nil for anything that isn't a chat update.
    public static func state(fromFrame text: String) -> ChatState? {
        struct Head: Decodable { let type: String }
        struct Body: Decodable { let payload: ChatState }
        guard let data = text.data(using: .utf8),
              let head = try? JSONDecoder().decode(Head.self, from: data), head.type == "chat" else { return nil }
        return (try? JSONDecoder().decode(Body.self, from: data))?.payload
    }

    /// The body of a send: { from, text }. Backstage reads who it's for from an @station at the start.
    public static func sendBody(from: String, text: String) -> Data {
        (try? JSONSerialization.data(withJSONObject: ["from": from, "text": text])) ?? Data()
    }

    /// Who a message is for, read the same way Backstage reads it (server/chat.js parseMention):
    /// "@FOH drums up?" → "FOH"; "@everyone …" or "@all …" → "all"; no @ at the start → "all".
    /// Nil while it starts with @ but no station matches yet.
    public static func recipient(of text: String, stations: [String]) -> String? {
        let t = text.drop { $0 == " " }
        guard t.first == "@" else { return "all" }
        let rest = t.dropFirst()
        for name in (stations + ["everyone", "all"]).sorted(by: { $0.count > $1.count }) {
            guard rest.count >= name.count, rest.prefix(name.count).lowercased() == name.lowercased() else { continue }
            let after = rest.dropFirst(name.count)
            if let c = after.first, !" ,:.-–—".contains(c) { continue }
            return name == "everyone" || name == "all" ? "all" : name
        }
        return nil
    }

    /// The stations to offer while someone is typing an @mention at the start ("@Ca" → Cameras),
    /// with "everyone" first. Empty when the text doesn't start with @ or the mention is finished.
    public static func suggestions(for text: String, stations: [String], me: String) -> [String] {
        guard text.first == "@" else { return [] }
        let q = text.dropFirst().lowercased()
        return (["everyone"] + stations.filter { $0 != me }).filter { $0.lowercased().hasPrefix(q) }
    }

    /// Backstage's error message from a failed request ({ "error": "…" }), or a plain one.
    public static func errorText(_ data: Data?, status: Int) -> String {
        if let data, let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let e = o["error"] as? String, !e.isEmpty { return e }
        switch status {
        case 401: return "Backstage didn't accept the chat key. Copy it again from Backstage (Admin, Production chat) into Setup, Backstage chat."
        case 404: return "That isn't Backstage, or it's too old for chat. Check the address in Setup, Backstage chat."
        default: return "Backstage answered with an error (\(status))."
        }
    }
}

/// The Backstage chat key, kept in this Mac's Keychain (never in the setup file).
public enum ChatKey {
    private static let service = "Camera Control Backstage chat key"
    private static let account = "backstage"
    /// Read once, then kept in memory: opening the Keychain item can make macOS ask for the
    /// Mac's password after the app is rebuilt, and that shouldn't happen on every message.
    private static var cached: String?

    public static func load() -> String? {
        if let cached { return cached }
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account, kSecReturnData as String: true,
                                kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data,
              let s = String(data: data, encoding: .utf8), !s.isEmpty else { return nil }
        cached = s
        return s
    }

    /// Saves (or replaces) the key. Returns false if the Keychain refused.
    @discardableResult
    public static func save(_ key: String) -> Bool {
        let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !k.isEmpty else { return false }
        clear()
        let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                   kSecAttrAccount as String: account, kSecAttrLabel as String: service,
                                   kSecValueData as String: Data(k.utf8)]
        let ok = SecItemAdd(item as CFDictionary, nil) == errSecSuccess
        if ok { cached = k }
        return ok
    }

    public static func clear() {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account]
        SecItemDelete(q as CFDictionary)
        cached = nil
    }

    /// Whether a key is saved, without reading it (so macOS never asks for the Mac's password to answer).
    public static var isSaved: Bool {
        if cached != nil { return true }
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account, kSecReturnAttributes as String: true,
                                kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess
    }
}
