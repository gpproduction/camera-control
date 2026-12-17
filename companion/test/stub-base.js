// Stand-in for @companion-module/base so the module can run in a test without Companion.
export const InstanceStatus = { Ok: "ok", Connecting: "connecting", ConnectionFailure: "connection_failure", AuthenticationFailure: "auth", UnknownWarning: "warning" };
export const combineRgb = (r, g, b) => (r << 16) + (g << 8) + b;
export let lastInstance = null;
export class InstanceBase {
  constructor() { this.label = "cc"; this.logs = []; this.vars = {}; lastInstance = this; }
  log(level, m) { this.logs.push(`${level}: ${m}`); }
  updateStatus(s, m) { this.status = s; this.statusMsg = m; }
  setActionDefinitions(d) { this.actions = d; }
  setFeedbackDefinitions(d) { this.feedbacks = d; }
  setVariableDefinitions(d) { this.varDefs = d; }
  setPresetDefinitions(d) { this.presets = d; }
  setVariableValues(v) { Object.assign(this.vars, v); }
  checkFeedbacks() {}
}
export function runEntrypoint(Cls) { globalThis.__ModuleClass = Cls; }
