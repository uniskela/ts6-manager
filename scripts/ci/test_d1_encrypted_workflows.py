"""Keep source integration and the public transport outside publication authority."""
from pathlib import Path
from unittest import TestCase

import yaml

ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    return yaml.load((ROOT / ".github" / "workflows" / name).read_text(), Loader=yaml.BaseLoader)


class EncryptedWorkflowTests(TestCase):
    def test_builder_is_manual_and_only_transfers_ciphertext(self):
        build = workflow("stage-discord-bridge-private-beta.yml")
        self.assertEqual(set(build["on"]), {"workflow_dispatch"})
        job, = build["jobs"].values()
        self.assertFalse({"packages", "id-token", "attestations"} & job["permissions"].keys())
        for step in job["steps"]:
            self.assertNotIn("D1_HANDOFF_AGE_IDENTITY", step.get("env", {}))
        transfer, = [step for step in job["steps"] if "upload-artifact" in step.get("uses", "")]
        self.assertEqual(transfer["with"]["path"], "${{ runner.temp }}/d1-public-artifact/handoff.age")
        self.assertEqual(transfer["with"]["retention-days"], "1")

    def test_publisher_is_manual_and_separates_signing_from_package_write(self):
        publication = workflow("publish-discord-bridge-private-beta.yml")
        self.assertEqual(set(publication["on"]), {"workflow_dispatch"})
        attest, publish = (publication["jobs"][name] for name in ("attest", "publish"))
        self.assertEqual(attest["environment"], "discord-bridge-private-attest")
        self.assertEqual(publish["environment"], "discord-bridge-private-beta")
        self.assertEqual(publish["needs"], "attest")
        self.assertEqual(attest["permissions"]["id-token"], "write")
        self.assertNotIn("packages", attest["permissions"])
        self.assertEqual(publish["permissions"]["packages"], "write")
        self.assertNotIn("id-token", publish["permissions"])
        names = [step["name"] for step in publish["steps"]]
        self.assertLess(names.index("Verify owner approval for this run"),
                        names.index("Verify and retrieve the exact ciphertext artifact"))
        self.assertLess(names.index("Verify attestation before loading or authenticating to GHCR"),
                        names.index("Load and verify the attested image without executing it"))
