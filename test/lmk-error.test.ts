import assert from "node:assert/strict";
import test from "node:test";
import { lmkErrorCode } from "../src/lmk-error.ts";

test("LMK retry classification trusts only pre-send codes and complete legacy stderr", () => {
  for (const code of ["unknown_member", "invalid_reply_reference"]) {
    assert.equal(lmkErrorCode({ stderr: JSON.stringify({ code, error: "changed wording" }) }), code);
  }
  const legacy = "letmeknow: no member of G_OWNER has a fingerprint that begins abc";
  assert.equal(lmkErrorCode({ stderr: legacy + "\n" }), "unknown_member");
  assert.equal(lmkErrorCode({ stderr: "letmeknow: no message has an id that begins abc" }), "invalid_reply_reference");
  for (const error of [new Error(legacy), null, { stderr: "unavailable\n" + legacy }, { stderr: '{"code":"unknown"}' }]) {
    assert.equal(lmkErrorCode(error), undefined);
  }
});
