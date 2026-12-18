import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MembraneCouplingHaltError,
  NamakaMembraneCouplingGate,
  NodeLoopbackMembraneTransport,
} from "../src/namakaMembraneAdapter.js";

describe("NamakaMembraneCouplingGate", () => {
  const manifestPath = path.resolve(process.cwd(), "governance/namakaos-membrane-coupling.json");

  it("validates the committed governance/namakaos-membrane-coupling.json contract and rejects invalid mutations", () => {
    const gate = new NamakaMembraneCouplingGate();
    const rawManifest = fs.readFileSync(manifestPath, "utf8");
    expect(() => gate.assertCouplingManifestValid(rawManifest)).not.toThrow();

    expect(() => gate.assertCouplingManifestValid("not-json")).toThrowError(MembraneCouplingHaltError);
    expect(() => gate.assertCouplingManifestValid("[]")).toThrowError(MembraneCouplingHaltError);
    expect(() => gate.assertCouplingManifestValid(JSON.stringify({ schema_version: "wrong.v0" }))).toThrow(
      /MEMBRANE_SCHEMA_INVALID/
    );
    expect(() =>
      gate.assertCouplingManifestValid(JSON.stringify({ schema_version: "namaka.satellite_membrane_coupling.v1" }))
    ).toThrow(/MEMBRANE_COUPLING_MISSING/);

    const badBypass = JSON.parse(rawManifest) as Record<string, unknown>;
    (badBypass["mandatory_couplings"] as Record<string, unknown>)["capability_broker"] = {
      endpoint: "http://127.0.0.1:18741/mcp",
      direct_mcp_or_rag_bypass: "allowed",
    };
    expect(() => gate.assertCouplingManifestValid(JSON.stringify(badBypass))).toThrow(
      /MEMBRANE_BROKER_BYPASS_FORBIDDEN/
    );

    const badLlm = JSON.parse(rawManifest) as Record<string, unknown>;
    (badLlm["mandatory_couplings"] as Record<string, unknown>)["perceptual_materialization"] = {
      llm_in_materializer_path: "allowed",
    };
    expect(() => gate.assertCouplingManifestValid(JSON.stringify(badLlm))).toThrow(
      /MEMBRANE_LLM_MATERIALIZER_FORBIDDEN/
    );

    const badNeg = JSON.parse(rawManifest) as Record<string, unknown>;
    badNeg["negative_space_invariants"] = {
      telemetry_enabled: true,
      hidden_fallback_allowed: false,
      self_asserted_approval_allowed: false,
    };
    expect(() => gate.assertCouplingManifestValid(JSON.stringify(badNeg))).toThrow(
      /MEMBRANE_NEGATIVE_SPACE_VIOLATION/
    );
  });

  it("executes a real HTTP loopback chain across Broker, NovaLink CAL, Chaumian Blind Entitlement, and Living Material, and fails closed on replay, bypass, PII, and unavailable dependency", async () => {
    const spentPreimages = new Set<string>();
    const validBundleSha = "a".repeat(64);

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        res.setHeader("Content-Type", "application/json");

        if (req.url === "/mcp") {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "1",
              result: { serverInfo: { name: "capability-broker", version: "1.0.0" } },
            })
          );
          return;
        }
        if (req.url === "/v1/cal/activate") {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, decision: { permitted: true }, serverSeq: 1 }));
          return;
        }
        if (req.url === "/v1/boundary/scrub-incomplete") {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, scrubbed: { strippedHeaderNames: [] } }));
          return;
        }
        if (req.url === "/v1/boundary/scrub") {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              ok: true,
              scrubbed: { strippedHeaderNames: ["user-agent", "x-forwarded-for"] },
            })
          );
          return;
        }
        if (req.url === "/v1/membrane/entitlements/blind-redeem") {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          const preimage = typeof parsed["token_preimage"] === "string" ? parsed["token_preimage"] : "";
          if (spentPreimages.has(preimage)) {
            res.writeHead(409);
            res.end(JSON.stringify({ ok: false, error: "payment.nullifier_replayed" }));
            return;
          }
          spentPreimages.add(preimage);
          res.writeHead(200);
          res.end(
            JSON.stringify({
              ok: true,
              receipt: {
                sla_tier: "TIER_90",
                cryptographically_unlinked_from_issuance: true,
              },
            })
          );
          return;
        }
        if (req.url === "/v1/material/materialize") {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, bundle_sha256: validBundleSha }));
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ ok: false }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${String(addr.port)}`;
      const gate = new NamakaMembraneCouplingGate(`${base}/mcp`, new NodeLoopbackMembraneTransport(2000));

      const chaumianPayload = JSON.stringify({
        schema_version: "namaka.payment_boundary.blind_rsa.v2",
        blind_key_id: "blind-tier-90-epoch-2026q4",
        token_preimage: "b".repeat(64),
        unblinded_signature: "c".repeat(512),
      });

      const baseReq = {
        intentId: "measured-intent-001",
        agentId: "measured-by-nova",
        targetMcpEndpoint: `${base}/mcp`,
        calActivateEndpoint: `${base}/v1/cal/activate`,
        calScrubEndpoint: `${base}/v1/boundary/scrub`,
        needSignal: "pending_contract_valid_request",
        inboundPortsExposed: 0,
        entitlementRedeemEndpoint: `${base}/v1/membrane/entitlements/blind-redeem`,
        entitlementPayloadJson: chaumianPayload,
        livingMaterialEndpoint: `${base}/v1/material/materialize`,
        goldenSurfaceManifestJson: JSON.stringify({ manifest_version: "1.0", artifact_kind: "gui" }),
      };

      const receipt = await gate.executeGovernedMembraneCall(baseReq);
      expect(receipt).toEqual({
        brokerServerName: "capability-broker",
        calPermitted: true,
        strippedHeaderNames: ["user-agent", "x-forwarded-for"],
        redeemedSlaTier: "TIER_90",
        cryptographicallyUnlinked: true,
        materialBundleSha256: validBundleSha,
      });

      await expect(gate.executeGovernedMembraneCall(baseReq)).rejects.toThrow(/MEMBRANE_ENTITLEMENT_REPLAYED/);

      await expect(
        gate.executeGovernedMembraneCall({ ...baseReq, targetMcpEndpoint: "http://127.0.0.1:19999/bypass" })
      ).rejects.toThrow(/MEMBRANE_DIRECT_BYPASS_DENIED/);

      await expect(
        gate.executeGovernedMembraneCall({ ...baseReq, inboundPortsExposed: 1 })
      ).rejects.toThrow(/MEMBRANE_INBOUND_PORT_DENIED/);

      await expect(
        gate.executeGovernedMembraneCall({ ...baseReq, needSignal: "GENERIC_KEEPALIVE_PING" })
      ).rejects.toThrow(/MEMBRANE_GENERIC_PING_WAKE_DENIED/);

      await expect(
        gate.executeGovernedMembraneCall({
          ...baseReq,
          entitlementPayloadJson: JSON.stringify({
            schema_version: "namaka.payment_boundary.v1",
            payer: "buyer@example.com",
          }),
        })
      ).rejects.toThrow(/MEMBRANE_PAYER_PII_REJECTED/);

      await expect(
        gate.executeGovernedMembraneCall({
          ...baseReq,
          entitlementPayloadJson: JSON.stringify({
            schema_version: "namaka.payment_boundary.v1",
            customer: "cus_123456789ABC",
          }),
        })
      ).rejects.toThrow(/MEMBRANE_PAYER_PII_REJECTED/);

      await expect(
        gate.executeGovernedMembraneCall({
          ...baseReq,
          entitlementPayloadJson: "{\"schema_version\":\"namaka.payment_boundary.v1\",\"payer\":\"buyer\\u0040example.com\"}",
        })
      ).rejects.toThrow(/MEMBRANE_PAYER_PII_REJECTED/);

      await expect(
        gate.executeGovernedMembraneCall({
          ...baseReq,
          calScrubEndpoint: `${base}/v1/boundary/scrub-incomplete`,
        })
      ).rejects.toThrow(/MEMBRANE_SCRUB_INCOMPLETE/);

      await expect(
        gate.executeGovernedMembraneCall({
          ...baseReq,
          entitlementPayloadJson: JSON.stringify({ schema_version: "legacy.v0" }),
        })
      ).rejects.toThrow(/MEMBRANE_ENTITLEMENT_SCHEMA_DENIED/);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    const closedGate = new NamakaMembraneCouplingGate(
      "http://127.0.0.1:1/mcp",
      new NodeLoopbackMembraneTransport(500)
    );
    await expect(
      closedGate.executeGovernedMembraneCall({
        intentId: "measured-closed",
        agentId: "measured-by-nova",
        targetMcpEndpoint: "http://127.0.0.1:1/mcp",
        calActivateEndpoint: "http://127.0.0.1:1/v1/cal/activate",
        calScrubEndpoint: "http://127.0.0.1:1/v1/boundary/scrub",
        needSignal: "USER_INTENT",
        inboundPortsExposed: 0,
        entitlementRedeemEndpoint: "http://127.0.0.1:1/v1/membrane/entitlements/blind-redeem",
        entitlementPayloadJson: JSON.stringify({
          schema_version: "namaka.payment_boundary.v1",
          token_preimage: "d".repeat(64),
        }),
        livingMaterialEndpoint: "http://127.0.0.1:1/v1/material/materialize",
        goldenSurfaceManifestJson: "{}",
      })
    ).rejects.toThrow(/MEMBRANE_DEPENDENCY_UNAVAILABLE/);
  });
});
