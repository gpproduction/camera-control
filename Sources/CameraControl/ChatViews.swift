import SwiftUI
import AppKit
import ControlEngine

// Production chat on screen: a Chat button in the top bar that opens a popover with a typing
// box (@ and a station sends to that station only) and the messages; a strip on Operate showing the newest message for
// this Mac with a Got it button; and Setup, Backstage chat.
//
// The typing box lives only in the popover. The popover is its own window, so while it's open
// Space, Return, the number keys and the arrows type there instead of cutting, fading or moving
// a camera; they go back to the switcher when it closes. It closes after each message is sent.

/// The Chat button in the top bar, with the number of messages waiting for "Got it".
struct ChatButton: View {
    @ObservedObject private var chat = BackstageChat.shared
    @State private var open = false

    /// Hidden until Setup has Backstage's address.
    var body: some View {
        if chat.link != .off { button }
    }

    private func tip(_ waiting: Int) -> String {
        waiting == 0 ? "Production chat with Front of House and ProPresenter"
            : "\(waiting) message\(waiting == 1 ? "" : "s") waiting for Got it"
    }

    private var button: some View {
        let waiting = chat.unanswered.count
        return Button { open.toggle() } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.bubble.right").font(.system(size: 12, weight: .semibold))
                LabelText("Chat", size: 11)
                if waiting > 0 {
                    Text("\(waiting)").font(.sans(11, .bold)).foregroundStyle(T.onAction)
                        .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
                        .background(Capsule().fill(T.accent))
                }
            }
            .foregroundStyle(chat.link == .online ? T.ink : T.inkMuted)
            .padding(.horizontal, 10).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: T.rSM).fill(waiting > 0 ? T.accent.opacity(0.18) : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: T.rSM).stroke(waiting > 0 ? T.accent.opacity(0.7) : T.lineStrong))
        }
        .buttonStyle(.plain)
        .help(tip(waiting))
        .popover(isPresented: $open, arrowEdge: .bottom) {
            ChatPanel(close: { open = false })
        }
    }
}

/// The chat itself, in the popover.
struct ChatPanel: View {
    @ObservedObject private var chat = BackstageChat.shared
    @ObservedObject private var store = Booth.shared.store
    let close: () -> Void
    @State private var text = ""
    @FocusState private var typing: Bool

    var body: some View {
        let station = store.config.backstage.station
        let stations = chat.state.stations
        let suggestions = BackstageChatWire.suggestions(for: text, stations: stations, me: station)
        let to = BackstageChatWire.recipient(of: text, stations: stations)
        VStack(alignment: .leading, spacing: T.s3) {
            HStack(spacing: T.s2) {
                Text("Production chat").font(.sans(15, .bold))
                Spacer()
                ChatLinkBadge()
            }
            Text("You are \(station). Space, Return and the number keys work the switcher again when this closes.")
                .font(.sans(11)).foregroundStyle(T.inkMuted).fixedSize(horizontal: false, vertical: true)

            if chat.link == .off {
                Text("Add Backstage's address in Setup, Backstage chat.").font(.sans(13))
            } else if chat.link == .online && !chat.state.enabled {
                Text("Chat is turned off in Backstage (Admin, Production chat).").font(.sans(13))
            } else {
                HStack(spacing: T.s2) {
                    TextField("Message everyone, or type @ to pick a station", text: $text)
                        .textFieldStyle(ControlFieldStyle())
                        .focused($typing)
                        .onSubmit {
                            // Return while the station list is showing picks the first one.
                            if let first = suggestions.first { text = "@\(first) " } else { sendTyped() }
                        }
                        .onChange(of: text) { _, t in if t.count > 320 { text = String(t.prefix(320)) } }
                    Button("Send", action: sendTyped)
                        .buttonStyle(ControlButton(kind: .primary))
                        .disabled(text.trimmingCharacters(in: .whitespaces).isEmpty || chat.sending || to == nil)
                }
                if !suggestions.isEmpty {
                    // The @ list: tap a station (or press Return for the first).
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
                }
            }
            if let p = chat.problem {
                Text(p).font(.sans(12, .semibold)).foregroundStyle(T.danger).fixedSize(horizontal: false, vertical: true)
            }

            Divider().overlay(T.line)
            if chat.state.messages.isEmpty {
                Text("No messages yet.").font(.sans(12)).foregroundStyle(T.inkSubtle)
                Spacer(minLength: 0)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: T.s2) {
                        ForEach(chat.state.messages) { m in ChatRow(message: m, station: station) }
                    }
                }
            }
        }
        .padding(T.s4)
        .frame(width: 400, height: 520, alignment: .topLeading)
        .background(T.surface)
        .onAppear {
            chat.problem = nil
            typing = true
        }
    }

    private func sendTyped() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !chat.sending else { return }
        chat.send(t) { ok in
            if ok { text = ""; close() }
        }
    }
}

/// One message in the list.
struct ChatRow: View {
    @ObservedObject private var chat = BackstageChat.shared
    let message: ChatMessage
    let station: String

    var body: some View {
        let m = message
        let waiting = m.needsAnswer(from: station)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: T.s2) {
                Text(m.from == station ? "You" : m.from).font(.sans(12, .bold))
                Text(m.to == "all" ? "to everyone" : (m.to == station ? "to you" : "to \(m.to)"))
                    .font(.sans(11)).foregroundStyle(T.inkMuted)
                Spacer(minLength: 0)
                Text(m.date.formatted(date: .omitted, time: .shortened)).font(.sans(11)).foregroundStyle(T.inkSubtle)
            }
            Text(m.text).font(.sans(m.cue ? 15 : 13, m.cue ? .bold : .regular))
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            if let item = m.item, !item.isEmpty {
                Text("During \(item)").font(.sans(11)).foregroundStyle(T.inkSubtle).lineLimit(1)
            }
            if waiting {
                Button("Got it") { chat.answer(m) }.buttonStyle(ControlButton(kind: .primary))
            } else if !m.ackedBy.isEmpty {
                Text("Got it: \(m.ackedBy.joined(separator: ", "))").font(.sans(11, .semibold)).foregroundStyle(T.success)
            }
        }
        .padding(T.s2 + 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: T.rMD).fill(waiting ? T.accent.opacity(0.16) : T.surfaceRaised))
        .overlay(RoundedRectangle(cornerRadius: T.rMD).stroke(waiting ? T.accent.opacity(0.7) : T.line))
        .opacity(m.isBetweenOthers(station) ? 0.55 : 1)
    }
}

/// The newest message for this Mac that hasn't had "Got it", across the top of the main window.
struct ChatBanner: View {
    @ObservedObject private var chat = BackstageChat.shared

    var body: some View {
        let waiting = chat.unanswered
        if let m = waiting.first {
            HStack(spacing: T.s3) {
                Text(m.to == "all" ? "\(m.from) to everyone" : m.from).font(.sans(13, .bold))
                Text(m.text).font(.sans(14, .semibold)).lineLimit(2)
                if waiting.count > 1 {
                    Text("and \(waiting.count - 1) more in Chat").font(.sans(12)).opacity(0.85)
                }
                Button("Got it") { chat.answer(m) }.buttonStyle(ControlButton())
            }
            .foregroundStyle(T.onAction)
            .padding(.leading, T.s4).padding(.trailing, T.s2).padding(.vertical, T.s2)
            .background(Capsule().fill(T.accent))
            .padding(.top, T.s3)
            .frame(maxWidth: 900)
        }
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
