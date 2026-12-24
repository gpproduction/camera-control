import SwiftUI
import AppKit
import ControlEngine

// Production chat on screen: a Chat button in the top bar that opens a popover laid out like
// Messages (and like Backstage's own chat screens): oldest at the top, this Mac's messages on the
// right, the typing box at the bottom (@ and a station sends to that station only). A new message
// pops up under the Chat button for a few seconds, then fades away, leaving the count on the
// button until the chat is opened; nobody has to press Got it to clear it. Setup, Backstage chat.
//
// The typing box lives only in the popover. The popover is its own window, so while it's open
// Space, Return, the number keys and the arrows type there instead of cutting, fading or moving
// a camera; they go back to the switcher when it closes. It closes after each message is sent.

/// The Chat button in the top bar, with the number of messages not seen yet.
struct ChatButton: View {
    @ObservedObject private var chat = BackstageChat.shared

    /// Hidden until Setup has Backstage's address.
    var body: some View {
        if chat.link != .off { button }
    }

    private func tip(_ unread: Int) -> String {
        unread == 0 ? "Production chat with Front of House and ProPresenter"
            : "\(unread) new message\(unread == 1 ? "" : "s") in Chat"
    }

    private var button: some View {
        let unread = chat.unread.count
        return Button { chat.panelOpen.toggle() } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.bubble.right").font(.system(size: 12, weight: .semibold))
                LabelText("Chat", size: 11)
                if unread > 0 {
                    Text("\(unread)").font(.sans(11, .bold)).foregroundStyle(T.onAction)
                        .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
                        .background(Capsule().fill(T.accent))
                }
            }
            .foregroundStyle(chat.link == .online ? T.ink : T.inkMuted)
            .padding(.horizontal, 10).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: T.rSM).fill(unread > 0 ? T.accent.opacity(0.18) : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: T.rSM).stroke(unread > 0 ? T.accent.opacity(0.7) : T.lineStrong))
        }
        .buttonStyle(.plain)
        .help(tip(unread))
        .accessibilityLabel(unread == 0 ? "Chat" : "Chat, \(unread) new")
        .popover(isPresented: $chat.panelOpen, arrowEdge: .bottom) {
            ChatPanel(close: { chat.panelOpen = false })
        }
        // The pop-up hangs under the button, its right edge lined up with the button's.
        .overlay(alignment: .topTrailing) { ChatToast().offset(y: 36) }
    }
}

/// A new message for a few seconds under the Chat button. It pops in, then fades away upward
/// into the button, where the count stays. Clicking it opens the chat.
struct ChatToast: View {
    @ObservedObject private var chat = BackstageChat.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack(alignment: .topTrailing) {
            if let m = chat.toast {
                Button { chat.panelOpen = true } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(m.to == "all" ? m.from : "\(m.from) to you").font(.sans(11, .semibold)).foregroundStyle(T.inkMuted)
                        Text(m.text).font(.sans(14)).foregroundStyle(T.ink).lineLimit(3)
                            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .frame(width: 300, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(T.surfaceRaised))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(T.lineStrong))
                    .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open the chat")
                .accessibilityLabel("New message from \(m.from): \(m.text)")
                .id(m.id)
                .transition(reduceMotion ? AnyTransition.opacity : AnyTransition.asymmetric(
                    insertion: AnyTransition.scale(scale: 0.92, anchor: .topTrailing).combined(with: .opacity),
                    removal: AnyTransition.offset(y: -18).combined(with: .scale(scale: 0.9, anchor: .top)).combined(with: .opacity)))
            }
        }
        .animation(.easeOut(duration: 0.3), value: chat.toast?.id)
        .fixedSize()
    }
}

/// The chat itself, in the popover.
struct ChatPanel: View {
    @ObservedObject private var chat = BackstageChat.shared
    @ObservedObject private var store = Booth.shared.store
    let close: () -> Void
    @State private var text = ""
    @FocusState private var typing: Bool
    /// The bottom of the list is on screen. New messages scroll into view only then.
    @State private var atEnd = true

    var body: some View {
        let station = store.config.backstage.station
        VStack(spacing: 0) {
            HStack(spacing: T.s2) {
                Text("Production chat").font(.sans(15, .bold))
                Spacer()
                ChatLinkBadge()
            }
            .padding(.horizontal, T.s4).padding(.vertical, T.s3)
            Divider().overlay(T.line)

            if chat.link == .off {
                note("Add Backstage's address in Setup, Backstage chat.")
            } else if chat.link == .online && !chat.state.enabled {
                note("Chat is turned off in Backstage (Admin, Production chat).")
            } else {
                messages(station)
                Divider().overlay(T.line)
                compose(station)
            }
        }
        .frame(width: 400, height: 540)
        .background(T.surface)
        .onAppear {
            chat.problem = nil
            typing = true
        }
    }

    private func note(_ s: String) -> some View {
        Text(s).font(.sans(13)).foregroundStyle(T.inkMuted).padding(T.s4)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// Oldest at the top, newest at the bottom. Opens at the newest. A new message scrolls into
    /// view when the bottom is already showing; scrolled up to read, the list stays put until
    /// you click into the typing box.
    private func messages(_ station: String) -> some View {
        let rows = chat.state.thread
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 2) {
                    if rows.isEmpty {
                        Text("No messages yet. Write one below to send it to every station.")
                            .font(.sans(12)).foregroundStyle(T.inkSubtle).multilineTextAlignment(.center)
                            .padding(.top, T.s5)
                    }
                    ForEach(rows) { row in ChatBubble(row: row, station: station) }
                    // A lazy stack shows and hides this as it scrolls in and out of view.
                    Color.clear.frame(height: 1).id("end")
                        .onAppear { atEnd = true }
                        .onDisappear { atEnd = false }
                }
                .padding(.horizontal, T.s3).padding(.bottom, T.s3)
            }
            .frame(maxHeight: .infinity)
            .onAppear { DispatchQueue.main.async { proxy.scrollTo("end", anchor: .bottom) } }
            .onChange(of: rows.last?.id) { _, _ in
                guard atEnd else { return }
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("end", anchor: .bottom) }
            }
            .onChange(of: typing) { _, now in
                guard now else { return } // going to write: back to the newest message
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
    }

    /// The typing box at the bottom, with the @ list above it and who it goes to.
    private func compose(_ station: String) -> some View {
        let stations = chat.state.stations
        let suggestions = BackstageChatWire.suggestions(for: text, stations: stations, me: station)
        let to = BackstageChatWire.recipient(of: text, stations: stations)
        let empty = text.trimmingCharacters(in: .whitespaces).isEmpty
        let canSend = !empty && !chat.sending && to != nil
        return VStack(alignment: .leading, spacing: T.s2) {
            if let p = chat.problem {
                Text(p).font(.sans(12, .semibold)).foregroundStyle(T.danger).fixedSize(horizontal: false, vertical: true)
            }
            if !suggestions.isEmpty {
                // The @ list: click a station (or press Return for the first).
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(suggestions, id: \.self) { name in
                        Button { text = "@\(name) "; typing = true } label: {
                            HStack(spacing: 2) {
                                Text("@").foregroundStyle(T.inkMuted)
                                Text(name).font(.sans(13, .semibold))
                                Spacer(minLength: T.s3)
                                if name == "everyone" { Text("all stations").font(.sans(11)).foregroundStyle(T.inkMuted) }
                            }
                            .padding(.horizontal, 8).frame(height: 28).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(4)
                .background(RoundedRectangle(cornerRadius: T.rMD).fill(T.surfaceRaised))
                .overlay(RoundedRectangle(cornerRadius: T.rMD).stroke(T.line))
            } else {
                Text(to == nil ? "Keep typing a station name." : to == "all" ? "To everyone" : "To \(to!) only")
                    .font(.sans(12, to == "all" ? .regular : .semibold))
                    .foregroundStyle(to == "all" || to == nil ? T.inkMuted : T.ink)
                    .padding(.leading, 4)
            }
            HStack(spacing: T.s2) {
                TextField("Message", text: $text)
                    .textFieldStyle(ControlFieldStyle())
                    .focused($typing)
                    .onSubmit {
                        // Return while the station list is showing picks the first one.
                        if let first = suggestions.first { text = "@\(first) " } else { sendTyped() }
                    }
                    .onChange(of: text) { _, t in if t.count > 320 { text = String(t.prefix(320)) } }
                Button(action: sendTyped) {
                    Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold)).foregroundStyle(T.onAction)
                        .frame(width: 28, height: 28).background(Circle().fill(T.accent))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .opacity(canSend ? 1 : 0.45)
                .help("Send")
                .accessibilityLabel("Send")
            }
            Text("You are \(station). Space, Return and the number keys work the switcher again when this closes.")
                .font(.sans(11)).foregroundStyle(T.inkSubtle).fixedSize(horizontal: false, vertical: true)
        }
        .padding(T.s3)
    }

    private func sendTyped() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !chat.sending else { return }
        chat.send(t) { ok in
            if ok { text = ""; close() }
        }
    }
}

/// One message: a bubble on the right for this Mac's, on the left with the sender's name for
/// everyone else's. One for this Mac that hasn't been answered has a Got it button beside it
/// (not under it, so it can't be mistaken for another message).
struct ChatBubble: View {
    @ObservedObject private var chat = BackstageChat.shared
    let row: ChatThreadRow
    let station: String

    var body: some View {
        let m = row.message
        let mine = m.from == station
        let waiting = m.needsAnswer(from: station)
        let acked = m.ackedBy.filter { $0 != m.from }
        VStack(spacing: 0) {
            if row.stamp {
                Text(m.date.formatted(date: .omitted, time: .shortened))
                    .font(.sans(11, .semibold)).foregroundStyle(T.inkSubtle)
                    .frame(maxWidth: .infinity).padding(.top, T.s3).padding(.bottom, T.s1)
            }
            VStack(alignment: mine ? .trailing : .leading, spacing: 3) {
                if !row.run, let who = sender(m, mine: mine) {
                    Text(who).font(.sans(11)).foregroundStyle(T.inkMuted).padding(.horizontal, 12)
                }
                HStack(spacing: T.s2) {
                    Text(m.text)
                        .font(.sans(14, m.cue ? .bold : .regular))
                        .foregroundStyle(mine ? T.onAction : T.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(mine ? T.accent : T.surfaceRaised))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(mine ? Color.clear : T.line))
                        .help(m.date.formatted(date: .omitted, time: .shortened))
                    if waiting {
                        Button { chat.answer(m) } label: { Label("Got it", systemImage: "checkmark") }
                            .buttonStyle(ControlButton(kind: .quiet))
                            .help("Let \(m.from) know you've seen it")
                    }
                }
                if !row.run, let item = m.item, !item.isEmpty {
                    caption("During \(item)")
                }
                if mine && !acked.isEmpty {
                    caption("Got it: \(acked.joined(separator: ", "))")
                }
            }
            .frame(maxWidth: 320, alignment: mine ? .trailing : .leading)
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
            .padding(.top, row.run ? 0 : T.s2)
            .opacity(m.isBetweenOthers(station) ? 0.55 : 1)
        }
    }

    private func sender(_ m: ChatMessage, mine: Bool) -> String? {
        if mine { return m.to == "all" ? nil : "To \(m.to)" }
        return m.to == "all" ? m.from : (m.to == station ? "\(m.from) to you" : "\(m.from) to \(m.to)")
    }

    private func caption(_ s: String) -> some View {
        Text(s).font(.sans(11)).foregroundStyle(T.inkSubtle).lineLimit(1).padding(.horizontal, 12)
    }
}

/// Whether Camera Control can hear Backstage's chat.
struct ChatLinkBadge: View {
    @ObservedObject private var chat = BackstageChat.shared
    var body: some View {
        switch chat.link {
        case .online: Badge(text: "Online", tone: .success, dot: true)
        case .connecting: Badge(text: "Connecting", tone: .warning, dot: true)
        case .offline: Badge(text: "Offline", tone: .danger, dot: true)
        case .off: Badge(text: "Not set up", dot: true)
        }
    }
}

/// Setup, Backstage chat: where Backstage is, which station this Mac is, and the chat key.
struct BackstageChatSetup: View {
    @EnvironmentObject var store: ConfigStore
    @ObservedObject private var chat = BackstageChat.shared
    @State private var address = ""
    @State private var key = ""
    @State private var keySaved = ChatKey.isSaved
    @State private var note: String?

    var body: some View {
        Card(title: "Backstage", help: "Backstage is the production dashboard on the NAS. Its chat lets Front of House, the ProPresenter operator and this Mac send each other short messages during a service. Camera Control only listens to Backstage and sends chat; Backstage can't control the switcher or the cameras through it.") {
            row("Address") {
                TextField("Such as 192.168.1.100:8080", text: $address).textFieldStyle(ControlFieldStyle()).frame(width: 240)
                    .onSubmit(saveAddress)
                Button("Connect", action: saveAddress).buttonStyle(ControlButton(kind: .primary))
                ChatLinkBadge()
            }
            row("This Mac is") {
                let current = store.config.backstage.station
                let options = chat.state.stations.contains(current) || chat.state.stations.isEmpty ? chat.state.stations : chat.state.stations + [current]
                if options.isEmpty {
                    Text(current).font(.sans(13))
                    Text("Connect to choose from Backstage's stations.").font(.sans(12)).foregroundStyle(T.inkSubtle)
                } else {
                    Picker("", selection: Binding(get: { current }, set: { v in store.update { $0.backstage.station = v } })) {
                        ForEach(options, id: \.self) { Text($0).tag($0) }
                    }
                    .labelsHidden().pickerStyle(.menu).frame(width: 180)
                    if !chat.state.stations.isEmpty && !chat.state.stations.contains(current) {
                        Text("Backstage has no station called \(current). Choose one.").font(.sans(12, .semibold)).foregroundStyle(T.warning)
                    }
                }
            }
            row("Chat key") {
                SecureField(keySaved ? "Saved in this Mac's Keychain" : "Paste the key from Backstage", text: $key)
                    .textFieldStyle(ControlFieldStyle()).frame(width: 240)
                    .onSubmit(saveKey)
                Button("Save", action: saveKey).buttonStyle(ControlButton())
                    .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if keySaved {
                    Button("Remove") { ChatKey.clear(); keySaved = false; note = "Key removed. Camera Control can still show messages but can't send them." }
                        .buttonStyle(ControlButton(kind: .quiet))
                }
            }
            Text("In Backstage, open Admin, then Production chat. Copy the Camera Control key from there and paste it here. Without it Camera Control shows the messages but can't send or answer them.")
                .font(.sans(12)).foregroundStyle(T.inkMuted).fixedSize(horizontal: false, vertical: true)
            if let note {
                Text(note).font(.sans(12, .semibold)).foregroundStyle(T.inkMuted).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: 760, alignment: .leading)
        .onAppear { address = store.config.backstage.address; keySaved = ChatKey.isSaved }
        .onChange(of: store.config.backstage.address) { _, a in address = a }
    }

    private func row<C: View>(_ label: String, @ViewBuilder _ content: () -> C) -> some View {
        HStack(alignment: .center, spacing: T.s3) {
            Text(label).font(.sans(12, .semibold)).foregroundStyle(T.inkMuted).frame(width: 130, alignment: .leading)
            content()
            Spacer(minLength: 0)
        }
    }

    private func saveAddress() {
        let a = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if !a.isEmpty && BackstageChatWire.baseURL(a) == nil {
            note = "That doesn't look like an address. Type it like 192.168.1.100:8080."
            return
        }
        note = nil
        if a == store.config.backstage.address { chat.reconnect() } else { store.update { $0.backstage.address = a } }
    }

    private func saveKey() {
        let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !k.isEmpty else { return }
        if ChatKey.save(k) {
            key = ""; keySaved = true; note = "Key saved in this Mac's Keychain."
        } else {
            note = "The Keychain didn't accept the key. Try again."
        }
    }
}
