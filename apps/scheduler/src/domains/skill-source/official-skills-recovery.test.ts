import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveInheritedOfficialSkillsPolicy,
  OfficialSkillsRecoveryError,
} from "./official-skills-recovery.js";

test("#1609 P1-3 deriveInheritedOfficialSkillsPolicy preserves platform disabled and quarantined states", () => {
  assert.deepEqual(
    deriveInheritedOfficialSkillsPolicy({ trust_status: "trusted", enabled: true }),
    { trust_status: "trusted", enabled: true, auto_update: "on" },
  );
  assert.deepEqual(
    deriveInheritedOfficialSkillsPolicy({ trust_status: "trusted", enabled: false }),
    { trust_status: "trusted", enabled: false, auto_update: "default" },
  );
  assert.deepEqual(
    deriveInheritedOfficialSkillsPolicy({ trust_status: "disabled", enabled: false }),
    { trust_status: "disabled", enabled: false, auto_update: "default" },
  );
  assert.deepEqual(
    deriveInheritedOfficialSkillsPolicy({ trust_status: "quarantined", enabled: true }),
    { trust_status: "quarantined", enabled: false, auto_update: "default" },
  );
  assert.deepEqual(
    deriveInheritedOfficialSkillsPolicy({ trust_status: "unexpected", enabled: true }),
    { trust_status: "disabled", enabled: false, auto_update: "default" },
  );
});

test("#1609 P1-3 OfficialSkillsRecoveryError keeps fail-closed 409 status and structured details", () => {
  const err = new OfficialSkillsRecoveryError("OFFICIAL_SKILLS_RECOVERY_CONFLICT", "conflict", {
    conflict_kind: "canonical_repo",
    conflict_source_id: "00000000-0000-4000-8000-000000000001",
  });
  assert.equal(err.statusCode, 409);
  assert.equal(err.code, "OFFICIAL_SKILLS_RECOVERY_CONFLICT");
  assert.equal(err.error_code, "OFFICIAL_SKILLS_RECOVERY_CONFLICT");
  assert.equal(err.details?.conflict_kind, "canonical_repo");
});
