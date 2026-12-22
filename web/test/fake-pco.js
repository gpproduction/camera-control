// A pretend Planning Center Services API for tests (made-up people).
import http from "node:http";

export async function fakePco({ appId = "app", secret = "sec" } = {}) {
  const pco = { requests: [] };
  const person = (id, name, pos, status = "C", photo = true) => ({ type: "PlanPerson", id: `pp${id}${pos}`, attributes: { name, status, team_position_name: pos,
    photo_thumbnail: photo ? `https://avatars.planningcenteronline.com/uploads/person/${id}/avatar.jpg` : "https://evil.example/x.jpg" },
    relationships: { person: { data: { type: "Person", id: String(id) } }, team: { data: { type: "Team", id: "t1" } } } });
  const server = http.createServer((req, res) => {
    pco.requests.push(`${req.method} ${req.url}`);
    const ok = req.headers.authorization === "Basic " + Buffer.from(`${appId}:${secret}`).toString("base64");
    const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (!ok) return send(401, { errors: [{ title: "Unauthorized" }] });
    if (req.method !== "GET") return send(405, {});
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/services/v2/service_types") return send(200, { data: [{ id: "11", attributes: { name: "Youth" } }, { id: "22", attributes: { name: "Sunday Morning" } }] });
    if (u.pathname === "/services/v2/service_types/22/plans") return send(200, { data: u.searchParams.get("filter") === "future" ? [{ id: "900", attributes: { title: "Advent 2", dates: "December 6, 2026", sort_date: "2026-12-06T14:00:00Z" } }] : [] });
    const one = /^\/services\/v2\/service_types\/22\/plans\/(900|901)$/.exec(u.pathname);
    if (one) return send(200, { data: { id: one[1], attributes: { title: one[1] === "900" ? "Advent 2" : "Advent 3", dates: one[1] === "900" ? "December 6, 2026" : "December 13, 2026" } } });
    if (/^\/services\/v2\/service_types\/22\/plans\/(900|901)\/team_members$/.test(u.pathname)) return send(200, {
      data: [person(1, "Ann Example", "Vocals"), person(1, "Ann Example", "Keys"), person(2, "Ben Sample", "Vocals", "U", false), person(3, "Cy Test", "Drums"), person(4, "Dee Nope", "Vocals", "D"), person(5, "Sam Speaker", "Speaking Pastor", "U")],
      included: [{ type: "Team", id: "t1", attributes: { name: "Worship Team" } }], links: {} });
    const pm = /^\/services\/v2\/people\/(\d+)$/.exec(u.pathname);
    if (pm) return send(200, { data: { type: "Person", id: pm[1], attributes: { name_prefix: pm[1] === "2" ? "Dr." : "" } } });
    send(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  pco.url = `http://127.0.0.1:${server.address().port}`;
  pco.close = () => server.close();
  return pco;
}
