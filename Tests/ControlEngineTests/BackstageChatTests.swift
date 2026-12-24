import XCTest
import ControlEngine

/// Reading Backstage's chat: frames, addresses, and who still needs to say "Got it".
final class BackstageChatTests: XCTestCase {

    private let frame = """
    {"type":"chat","payload":{"enabled":true,"stations":["FOH","Cameras","ProPresenter"],"cues":["Standby"],
     "messages":[
      {"id":"b","at":1766300000000,"from":"FOH","to":"Cameras","text":"Ready on 2?","cue":false,"planId":"p1","item":"Welcome","acks":{}},
      {"id":"a","at":1766299990000,"from":"ProPresenter","to":"all","text":"Standby","cue":true,"acks":{"FOH":1766299995000}},
      {"id":"c","at":1766299980000,"from":"FOH","to":"ProPresenter","text":"Lyrics late","acks":{}},
      {"id":"d","at":1766299970000,"from":"Cameras","to":"FOH","text":"Copy","acks":{}},
      {"oops":true}
     ]}}
    """

    func testReadsAChatFrameAndSkipsAMessageItCantRead() throws {
        let s = try XCTUnwrap(BackstageChatWire.state(fromFrame: frame))
        XCTAssertTrue(s.enabled)
        XCTAssertEqual(s.stations, ["FOH", "Cameras", "ProPresenter"])
        XCTAssertEqual(s.messages.map(\.id), ["b", "a", "c", "d"])
        XCTAssertEqual(s.messages[0].item, "Welcome")
        XCTAssertTrue(s.messages[1].cue)
        XCTAssertEqual(s.messages[1].ackedBy, ["FOH"])
    }

    func testIgnoresOtherFrames() {
        XCTAssertNil(BackstageChatWire.state(fromFrame: #"{"type":"analyzer","payload":{"bands":[1,2,3]}}"#))
        XCTAssertNil(BackstageChatWire.state(fromFrame: "not json"))
    }

    func testWhatThisStationStillNeedsToAnswer() throws {
        let s = try XCTUnwrap(BackstageChatWire.state(fromFrame: frame))
        // To Cameras directly, and to everyone: both wait for Cameras. Its own message and one between others don't.
        XCTAssertEqual(s.unanswered(for: "Cameras").map(\.id), ["b", "a"])
        // FOH already answered the cue to everyone.
        XCTAssertEqual(s.unanswered(for: "FOH").map(\.id), ["d"])
        XCTAssertTrue(s.messages[2].isBetweenOthers("Cameras"))
        XCTAssertFalse(s.messages[1].isBetweenOthers("Cameras"))
        XCTAssertEqual(s.targets(for: "Cameras"), ["all", "FOH", "ProPresenter"])
    }

    func testNewMessagesToPopUp() throws {
        let s = try XCTUnwrap(BackstageChatWire.state(fromFrame: frame))
        var earlier = s
        earlier.messages.removeFirst(2) // "b" and "a" are new
        XCTAssertEqual(s.arrivals(after: earlier, for: "Cameras").map(\.id), ["b", "a"])
        // FOH sent "b" itself, so only the message to everyone pops up there.
        XCTAssertEqual(s.arrivals(after: earlier, for: "FOH").map(\.id), ["a"])
        XCTAssertEqual(s.arrivals(after: s, for: "Cameras").map(\.id), [])
    }

    func testThreadIsOldestFirstWithTimesAndRuns() {
        func m(_ id: String, _ minutes: Double, _ from: String, _ to: String = "all") -> ChatMessage {
            ChatMessage(id: id, at: minutes * 60_000, from: from, to: to, text: id)
        }
        // Newest first, as Backstage sends them.
        let s = ChatState(enabled: true, stations: [], messages: [m("e", 30, "FOH"), m("d", 4, "FOH", "Cameras"), m("c", 2, "FOH"), m("b", 1, "FOH"), m("a", 0, "Cameras")])
        let t = s.thread
        XCTAssertEqual(t.map(\.id), ["a", "b", "c", "d", "e"])
        XCTAssertEqual(t.map(\.stamp), [true, false, false, false, true])
        // "c" follows "b" from FOH to everyone; "d" goes to Cameras only, so it gets its name again.
        XCTAssertEqual(t.map(\.run), [false, false, true, false, false])
    }

    func testAddresses() {
        XCTAssertEqual(BackstageChatWire.baseURL("192.168.1.100:8080")?.absoluteString, "http://192.168.1.100:8080")
        XCTAssertEqual(BackstageChatWire.baseURL(" http://192.168.1.100:8080/admin ")?.absoluteString, "http://192.168.1.100:8080")
        XCTAssertEqual(BackstageChatWire.baseURL("HTTPS://backstage.example")?.absoluteString, "https://backstage.example")
        XCTAssertNil(BackstageChatWire.baseURL(""))
        XCTAssertNil(BackstageChatWire.baseURL("ftp://x"))
        XCTAssertNil(BackstageChatWire.baseURL("not an address"))
        let base = BackstageChatWire.baseURL("192.168.1.100:8080")!
        XCTAssertEqual(BackstageChatWire.socketURL(base)?.absoluteString, "ws://192.168.1.100:8080/ws?topics=chat")
        XCTAssertEqual(BackstageChatWire.socketURL(URL(string: "https://b.example")!)?.absoluteString, "wss://b.example/ws?topics=chat")
    }

    func testSendBodyAndErrors() throws {
        let body = BackstageChatWire.sendBody(from: "Cameras", text: "@FOH Ready")
        let o = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(o["from"] as? String, "Cameras")
        XCTAssertEqual(o["text"] as? String, "@FOH Ready")
        XCTAssertNil(o["to"])
        XCTAssertEqual(BackstageChatWire.errorText(Data(#"{"error":"Type a message first."}"#.utf8), status: 400), "Type a message first.")
        XCTAssertTrue(BackstageChatWire.errorText(nil, status: 401).contains("chat key"))
    }

    /// Same rule as Backstage's parseMention (test/chat.test.js).
    func testAtMentions() {
        let st = ["FOH", "Cameras", "Stage", "Stage Left"]
        XCTAssertEqual(BackstageChatWire.recipient(of: "drums up?", stations: st), "all")
        XCTAssertEqual(BackstageChatWire.recipient(of: "@FOH drums up?", stations: st), "FOH")
        XCTAssertEqual(BackstageChatWire.recipient(of: "@foh: drums up?", stations: st), "FOH")
        XCTAssertEqual(BackstageChatWire.recipient(of: "@Stage Left mic 4", stations: st), "Stage Left")
        XCTAssertEqual(BackstageChatWire.recipient(of: "@Stage mic 4", stations: st), "Stage")
        XCTAssertEqual(BackstageChatWire.recipient(of: "@everyone wrap", stations: st), "all")
        XCTAssertNil(BackstageChatWire.recipient(of: "@FOHx hi", stations: st))
        XCTAssertNil(BackstageChatWire.recipient(of: "@Lo", stations: st))

        XCTAssertEqual(BackstageChatWire.suggestions(for: "@", stations: st, me: "Cameras"), ["everyone", "FOH", "Stage", "Stage Left"])
        XCTAssertEqual(BackstageChatWire.suggestions(for: "@st", stations: st, me: "Cameras"), ["Stage", "Stage Left"])
        XCTAssertEqual(BackstageChatWire.suggestions(for: "@Stage L", stations: st, me: "Cameras"), ["Stage Left"])
        XCTAssertEqual(BackstageChatWire.suggestions(for: "@FOH ", stations: st, me: "Cameras"), [])
        XCTAssertEqual(BackstageChatWire.suggestions(for: "hi @", stations: st, me: "Cameras"), [])
        XCTAssertEqual(BackstageChatWire.suggestions(for: "@Cam", stations: st, me: "Cameras"), []) // not yourself
    }
}
