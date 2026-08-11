import { describe, expect, it } from "vitest";
import { mapStopReason } from "../src/protocol/types.js";

describe("mapStopReason", () => {
  it("maps end_turn to AWAITING_INPUT", () => {
    expect(mapStopReason("end_turn")).toEqual({ kind: "AWAITING_INPUT" });
  });

  it("maps every known failure reason to ERROR with a specific code", () => {
    expect(mapStopReason("max_tokens")).toEqual({ kind: "ERROR", errorCode: "E_MAX_TOKENS" });
    expect(mapStopReason("max_turn_requests")).toEqual({
      kind: "ERROR",
      errorCode: "E_MAX_TURN_REQUESTS",
    });
    expect(mapStopReason("refusal")).toEqual({ kind: "ERROR", errorCode: "E_REFUSAL" });
    expect(mapStopReason("cancelled")).toEqual({ kind: "ERROR", errorCode: "E_CANCELLED" });
  });

  it("never maps an unknown stop reason to success", () => {
    expect(mapStopReason("some_future_reason")).toEqual({
      kind: "ERROR",
      errorCode: "E_UNKNOWN_STOP_REASON",
    });
    expect(mapStopReason("")).toEqual({ kind: "ERROR", errorCode: "E_UNKNOWN_STOP_REASON" });
  });
});
