import XCTest
import ControlEngine

/// Reading Backstage's chat: frames, addresses, and who still needs to say "Got it".
final class BackstageChatTests: XCTestCase {

    private let frame = """
    {"type":"chat","payload":{"enabled":true,"stations":["FOH","Cameras","ProPresenter"],"cues":["Standby","Ready"],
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
        XCTAssertEqual(s.cues, ["Standby", "Ready"])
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
        let body = BackstageChatWire.sendBody(from: "Cameras", to: "FOH", text: "Ready", cue: true)
        let o = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(o["from"] as? String, "Cameras")
        XCTAssertEqual(o["to"] as? String, "FOH")
        XCTAssertEqual(o["text"] as? String, "Ready")
        XCTAssertEqual(o["cue"] as? Bool, true)
        XCTAssertEqual(BackstageChatWire.errorText(Data(#"{"error":"Type a message first."}"#.utf8), status: 400), "Type a message first.")
        XCTAssertTrue(BackstageChatWire.errorText(nil, status: 401).contains("chat key"))
    }
}
