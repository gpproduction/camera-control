import Foundation
import Combine
import ControlEngine

/// Production chat with Backstage: the messages Front of House, the ProPresenter
/// operator and this Mac send each other during a service.
///
/// Listens on Backstage's WebSocket for chat updates only, and reconnects on its own. Sends
/// and answers ("Got it") over HTTP with the chat key from the Keychain. Nothing here touches
/// the switcher or the cameras.
final class BackstageChat: ObservableObject {
    static let shared = BackstageChat()

    enum Link: Equatable {
        /// No Backstage address in Setup.
        case off
        case connecting
        case online
        case offline
    }

    @Published private(set) var state = ChatState()
    @Published private(set) var link: Link = .off
    @Published private(set) var sending = false
    /// Why the last send or "Got it" didn't go through. Cleared by the next one.
    @Published var problem: String?
    /// The newest message for this Mac, shown for a few seconds under the Chat button.
    @Published private(set) var toast: ChatMessage?
    /// Messages for this Mac that have been seen: shown in the open chat, or there when it was opened.
    @Published private(set) var readIDs: Set<String> = []
    /// The chat popover. Opening it counts every message as seen and puts the pop-up away.
    @Published var panelOpen = false {
        didSet { if panelOpen { markAllRead(); hideToast() } }
    }

    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 6
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()
    private var base: URL?
    private var task: URLSessionWebSocketTask?
    /// Bumped on every new connection, so callbacks from an old one are ignored.
    private var generation = 0
    private var retry: DispatchWorkItem?
    private var backoff: TimeInterval = 1
    private var pinger: Timer?
    private var bag = Set<AnyCancellable>()
    private var started = false

    /// Which station this Mac is in the chat (Setup, Backstage chat).
    var station: String { Booth.shared.store.config.backstage.station }

    /// Messages for this station it hasn't answered, newest first. Empty while chat is off in Backstage.
    var unanswered: [ChatMessage] { state.enabled ? state.unanswered(for: station) : [] }
    /// The number on the Chat button: messages for this Mac not seen yet and not answered.
    /// "Got it" isn't needed to clear it; opening the chat is enough.
    var unread: [ChatMessage] { unanswered.filter { !readIDs.contains($0.id) } }

    private var hasState = false
    private var toastHide: DispatchWorkItem?

    /// A chat update from Backstage. A message that arrives while the app is running pops up;
    /// the ones already there when it connects only count on the Chat button.
    private func take(_ s: ChatState) {
        let fresh = hasState ? s.arrivals(after: state, for: station) : []
        state = s
        hasState = true
        readIDs.formIntersection(s.messages.map(\.id))
        if panelOpen { markAllRead(); return }
        if s.enabled, let m = fresh.first { showToast(m) }
    }

    func markAllRead() { readIDs.formUnion(state.messages.map(\.id)) }

    private func showToast(_ m: ChatMessage) {
        toastHide?.cancel()
        toast = m
        let w = DispatchWorkItem { [weak self] in self?.toast = nil }
        toastHide = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: w)
    }

    func hideToast() {
        toastHide?.cancel(); toastHide = nil
        toast = nil
    }

    /// Follows the Backstage address in the setup file: connects, moves, or stops when it changes.
    func start() {
        guard !started else { return }
        started = true
        Booth.shared.store.$config
            .map(\.backstage.address)
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] address in self?.connect(address) }
            .store(in: &bag)
        // Backstage pings every 15 seconds; this notices a connection that died without saying so.
        pinger = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.ping() }
    }

    /// Try again now (Setup's Connect button), instead of waiting for the next retry.
    func reconnect() { connect(Booth.shared.store.config.backstage.address, force: true) }

    private func connect(_ address: String, force: Bool = false) {
        let url = BackstageChatWire.baseURL(address)
        if !force, url == base, link != .off { return }
        generation += 1
        retry?.cancel(); retry = nil
        task?.cancel(with: .goingAway, reason: nil); task = nil
        backoff = 1
        base = url
        hasState = false
        guard let url, let socket = BackstageChatWire.socketURL(url) else {
            link = .off
            state = ChatState()
            return
        }
        link = .connecting
        open(socket, generation)
    }

    private func open(_ url: URL, _ gen: Int) {
        let t = session.webSocketTask(with: url)
        t.maximumMessageSize = 1 << 20
        task = t
        t.resume()
        receive(t, gen)
    }

    private func receive(_ t: URLSessionWebSocketTask, _ gen: Int) {
        t.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, gen == self.generation else { return }
                switch result {
                case .success(let message):
                    let text: String?
                    switch message {
                    case .string(let s): text = s
                    case .data(let d): text = String(data: d, encoding: .utf8)
                    @unknown default: text = nil
                    }
                    if let text, let s = BackstageChatWire.state(fromFrame: text) { self.take(s) }
                    // Backstage sends the chat as soon as the connection opens, so any frame means it's up.
                    self.link = .online
                    self.backoff = 1
                    self.receive(t, gen)
                case .failure:
                    self.dropped(gen)
                }
            }
        }
    }

    private func ping() {
        guard let t = task, link == .online else { return }
        let gen = generation
        t.sendPing { [weak self] error in
            guard error != nil else { return }
            DispatchQueue.main.async { self?.dropped(gen) }
        }
    }

    /// The connection ended: try again in 1, 2, 4 … up to 30 seconds. The last messages stay on screen.
    private func dropped(_ gen: Int) {
        guard gen == generation, base != nil else { return }
        task?.cancel(with: .goingAway, reason: nil); task = nil
        link = .offline
        let delay = backoff
        backoff = min(backoff * 2, 30)
        let w = DispatchWorkItem { [weak self] in
            guard let self, gen == self.generation, let base = self.base, let socket = BackstageChatWire.socketURL(base) else { return }
            self.open(socket, gen)
        }
        retry = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
    }

    // MARK: Sending

    /// Sends a message: to everyone, or to one station when it starts with @ and its name.
    /// `done(true)` once Backstage has it.
    func send(_ text: String, done: ((Bool) -> Void)? = nil) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        post("api/chat", BackstageChatWire.sendBody(from: station, text: String(body.prefix(320))), done: done)
    }

    /// "Got it" for a message.
    func answer(_ m: ChatMessage) {
        let body = (try? JSONSerialization.data(withJSONObject: ["from": station])) ?? Data()
        post("api/chat/\(m.id)/ack", body, done: nil)
    }

    private func post(_ path: String, _ body: Data, done: ((Bool) -> Void)?) {
        guard let base else {
            problem = "Add Backstage's address in Setup, Backstage chat."
            done?(false); return
        }
        guard let key = ChatKey.load() else {
            problem = "Add the chat key in Setup, Backstage chat. It's in Backstage under Admin, Production chat."
            done?(false); return
        }
        var r = URLRequest(url: base.appendingPathComponent(path))
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(key, forHTTPHeaderField: "x-chat-key")
        r.httpBody = body
        sending = true
        problem = nil
        session.dataTask(with: r) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.sending = false
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if error != nil || status == 0 {
                    self.problem = "Couldn't reach Backstage. Check the address in Setup, Backstage chat, then try again."
                    done?(false)
                } else if status != 200 {
                    self.problem = BackstageChatWire.errorText(data, status: status)
                    done?(false)
                } else {
                    done?(true)
                }
            }
        }.resume()
    }
}
