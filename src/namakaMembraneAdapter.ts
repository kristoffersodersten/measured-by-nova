import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";

export interface MembraneHttpResponse {
  readonly statusCode: number;
  readonly bodyText: string;
}

export interface MembraneHttpTransport {
  postJson(url: string, jsonBody: string): Promise<MembraneHttpResponse>;
}

export interface MembraneExecutionRequest {
  readonly intentId: string;
  readonly agentId: string;
  readonly targetMcpEndpoint: string;
  readonly calActivateEndpoint: string;
  readonly calScrubEndpoint: string;
  readonly needSignal: string;
  readonly inboundPortsExposed: number;
  readonly entitlementRedeemEndpoint: string;
  readonly entitlementPayloadJson: string;
  readonly livingMaterialEndpoint: string;
  readonly goldenSurfaceManifestJson: string;
}

export interface MembraneExecutionReceipt {
  readonly brokerServerName: string;
  readonly calPermitted: boolean;
  readonly strippedHeaderNames: readonly string[];
  readonly redeemedSlaTier: "TIER_50" | "TIER_70" | "TIER_90";
  readonly cryptographicallyUnlinked: boolean;
  readonly materialBundleSha256: string;
}

export class MembraneCouplingHaltError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;

  public constructor(code: string, message: string, httpStatus = 403) {
    super(`${code}: ${message}`);
    this.name = "MembraneCouplingHaltError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function parseJsonRecord(raw: string, errorCode: string, context: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new MembraneCouplingHaltError(errorCode, `Malformed JSON in ${context}`, 502);
  }
  if (!isRecord(parsed)) {
    throw new MembraneCouplingHaltError(errorCode, `Expected JSON object in ${context}`, 502);
  }
  return parsed;
}

export class NodeLoopbackMembraneTransport implements MembraneHttpTransport {
  private readonly timeoutMs: number;

  public constructor(timeoutMs = 4000) {
    this.timeoutMs = timeoutMs;
  }

  public postJson(url: string, jsonBody: string): Promise<MembraneHttpResponse> {
    return new Promise<MembraneHttpResponse>((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        reject(new MembraneCouplingHaltError("MEMBRANE_ENDPOINT_INVALID", `Invalid endpoint URL: ${url}`, 400));
        return;
      }
      const payloadBuffer = Buffer.from(jsonBody, "utf8");
      const client = target.protocol === "https:" ? https : http;
      const req = client.request(
        target,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(payloadBuffer.byteLength),
            Accept: "application/json",
            Connection: "close",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 502,
              bodyText: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );

      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error("request_timeout"));
      });

      req.on("error", (err: Error) => {
        reject(
          new MembraneCouplingHaltError(
            "MEMBRANE_DEPENDENCY_UNAVAILABLE",
            `Fail-closed transport error contacting ${url}: ${err.message}`,
            503
          )
        );
      });

      req.write(payloadBuffer);
      req.end();
    });
  }
}

const ALLOWED_NEED_SIGNALS = new Set<string>([
  "pending_contract_valid_request",
  "USER_INTENT",
  "SCHEDULED_WAKE",
  "DEPENDENCY_RECOVERY",
]);

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PROCESSOR_ID_PATTERN = /\b(?:cus|sub|pi|pm|ch|acct)_[A-Za-z0-9]{8,}\b/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function isValidSlaTier(tier: unknown): tier is "TIER_50" | "TIER_70" | "TIER_90" {
  return tier === "TIER_50" || tier === "TIER_70" || tier === "TIER_90";
}

export class NamakaMembraneCouplingGate {
  private readonly expectedBrokerEndpoint: string;
  private readonly transport: MembraneHttpTransport;

  public constructor(
    expectedBrokerEndpoint = "http://127.0.0.1:18741/mcp",
    transport: MembraneHttpTransport = new NodeLoopbackMembraneTransport()
  ) {
    this.expectedBrokerEndpoint = expectedBrokerEndpoint;
    this.transport = transport;
  }

  public assertCouplingManifestValid(manifestJsonText: string): void {
    const root = parseJsonRecord(manifestJsonText, "MEMBRANE_SCHEMA_INVALID", "coupling manifest");
    if (root["schema_version"] !== "namaka.satellite_membrane_coupling.v1") {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_SCHEMA_INVALID",
        `Unexpected coupling schema: ${String(root["schema_version"])}`,
        422
      );
    }
    const couplings = root["mandatory_couplings"];
    if (!isRecord(couplings)) {
      throw new MembraneCouplingHaltError("MEMBRANE_COUPLING_MISSING", "mandatory_couplings block missing", 422);
    }
    const broker = couplings["capability_broker"];
    if (
      !isRecord(broker) ||
      typeof broker["endpoint"] !== "string" ||
      broker["endpoint"].trim().length === 0 ||
      broker["direct_mcp_or_rag_bypass"] !== "forbidden"
    ) {
      throw new MembraneCouplingHaltError("MEMBRANE_BROKER_BYPASS_FORBIDDEN", "Capability Broker lock invalid", 422);
    }
    const material = couplings["perceptual_materialization"];
    if (!isRecord(material) || material["llm_in_materializer_path"] !== "forbidden") {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_LLM_MATERIALIZER_FORBIDDEN",
        "LLM in materializer path must be forbidden",
        422
      );
    }
    const negSpace = root["negative_space_invariants"];
    if (
      !isRecord(negSpace) ||
      negSpace["telemetry_enabled"] !== false ||
      negSpace["hidden_fallback_allowed"] !== false ||
      negSpace["self_asserted_approval_allowed"] !== false
    ) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_NEGATIVE_SPACE_VIOLATION",
        "Negative-space telemetry/fallback/self-approval invariants violated",
        422
      );
    }
  }

  public async executeGovernedMembraneCall(req: MembraneExecutionRequest): Promise<MembraneExecutionReceipt> {
    if (req.targetMcpEndpoint.trim() !== this.expectedBrokerEndpoint) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_DIRECT_BYPASS_DENIED",
        `Direct MCP/RAG bypass denied: ${req.targetMcpEndpoint} !== ${this.expectedBrokerEndpoint}`,
        403
      );
    }
    if (req.inboundPortsExposed !== 0) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_INBOUND_PORT_DENIED",
        "Outbound-only NovaLink membrane forbids opening inbound ports",
        403
      );
    }
    if (!ALLOWED_NEED_SIGNALS.has(req.needSignal)) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_GENERIC_PING_WAKE_DENIED",
        `Unauthenticated or generic ping cannot create execution mandate: ${req.needSignal}`,
        403
      );
    }
    const entInput = parseJsonRecord(
      req.entitlementPayloadJson,
      "MEMBRANE_ENTITLEMENT_MALFORMED",
      "entitlement payload"
    );
    const decodedEntitlementJson = JSON.stringify(entInput);
    if (
      EMAIL_PATTERN.test(req.entitlementPayloadJson) ||
      PROCESSOR_ID_PATTERN.test(req.entitlementPayloadJson) ||
      EMAIL_PATTERN.test(decodedEntitlementJson) ||
      PROCESSOR_ID_PATTERN.test(decodedEntitlementJson)
    ) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_PAYER_PII_REJECTED",
        "Raw or escaped payer email or payment-processor identifier rejected before boundary crossing",
        422
      );
    }
    const entSchema = entInput["schema_version"];
    if (entSchema !== "namaka.payment_boundary.v1" && entSchema !== "namaka.payment_boundary.blind_rsa.v2") {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_ENTITLEMENT_SCHEMA_DENIED",
        `Unsupported entitlement schema: ${String(entSchema)}`,
        422
      );
    }

    const brokerRes = await this.transport.postJson(
      req.targetMcpEndpoint,
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.intentId,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: req.agentId, version: "0.2.0" },
        },
      })
    );
    if (brokerRes.statusCode !== 200) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_BROKER_DENIED",
        `Capability-Broker rejected request (HTTP ${String(brokerRes.statusCode)})`,
        brokerRes.statusCode
      );
    }
    const brokerBody = parseJsonRecord(brokerRes.bodyText, "MEMBRANE_BROKER_MALFORMED", "broker response");
    const brokerResult = brokerBody["result"];
    if (!isRecord(brokerResult)) {
      throw new MembraneCouplingHaltError("MEMBRANE_BROKER_DENIED", "Missing MCP result envelope", 403);
    }
    const serverInfo = brokerResult["serverInfo"];
    const brokerServerName =
      isRecord(serverInfo) && typeof serverInfo["name"] === "string"
        ? serverInfo["name"]
        : "capability-broker";

    const calRes = await this.transport.postJson(
      req.calActivateEndpoint,
      JSON.stringify({
        intentId: req.intentId,
        actorId: req.agentId,
        needSignal: req.needSignal,
        outboundOnly: true,
        inboundPortsExposed: 0,
      })
    );
    if (calRes.statusCode !== 200) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_CAL_WAKE_DENIED",
        `NovaLink CAL rejected wake request (HTTP ${String(calRes.statusCode)})`,
        calRes.statusCode
      );
    }
    const calBody = parseJsonRecord(calRes.bodyText, "MEMBRANE_CAL_MALFORMED", "CAL activate response");
    const decision = calBody["decision"];
    if (!isRecord(decision) || decision["permitted"] !== true) {
      throw new MembraneCouplingHaltError("MEMBRANE_CAL_WAKE_DENIED", "NovaLink CAL decision not permitted", 403);
    }

    const scrubRes = await this.transport.postJson(
      req.calScrubEndpoint,
      JSON.stringify({
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.10",
          "User-Agent": "MeasuredSatellite/0.2.0",
        },
      })
    );
    if (scrubRes.statusCode !== 200) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_SCRUB_FAILED",
        `NovaLink header scrub failed (HTTP ${String(scrubRes.statusCode)})`,
        scrubRes.statusCode
      );
    }
    const scrubBody = parseJsonRecord(scrubRes.bodyText, "MEMBRANE_SCRUB_MALFORMED", "CAL scrub response");
    const scrubbedObj = scrubBody["scrubbed"];
    const rawStripped = isRecord(scrubbedObj) ? scrubbedObj["strippedHeaderNames"] : undefined;
    if (!Array.isArray(rawStripped) || !rawStripped.every((item): item is string => typeof item === "string")) {
      throw new MembraneCouplingHaltError("MEMBRANE_SCRUB_MALFORMED", "Missing strippedHeaderNames list", 502);
    }
    const strippedLower = new Set(rawStripped.map((h) => h.toLowerCase()));
    if (!strippedLower.has("x-forwarded-for") || !strippedLower.has("user-agent")) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_SCRUB_INCOMPLETE",
        "NovaLink CAL scrub did not confirm removal of X-Forwarded-For and User-Agent",
        502
      );
    }

    const entRes = await this.transport.postJson(req.entitlementRedeemEndpoint, req.entitlementPayloadJson);
    if (entRes.statusCode === 409) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_ENTITLEMENT_REPLAYED",
        "Nullifier replay detected by Payment Access Boundary",
        409
      );
    }
    if (entRes.statusCode !== 200) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_ENTITLEMENT_DENIED",
        `Payment Access Boundary rejected entitlement (HTTP ${String(entRes.statusCode)})`,
        entRes.statusCode
      );
    }
    const entBody = parseJsonRecord(entRes.bodyText, "MEMBRANE_ENTITLEMENT_MALFORMED", "entitlement response");
    const receiptObj = entBody["receipt"];
    if (!isRecord(receiptObj)) {
      throw new MembraneCouplingHaltError("MEMBRANE_RECEIPT_MISSING", "Missing entitlement receipt", 502);
    }
    const slaTier = receiptObj["sla_tier"];
    if (!isValidSlaTier(slaTier)) {
      throw new MembraneCouplingHaltError("MEMBRANE_TIER_INVALID", `Unknown SLA tier: ${String(slaTier)}`, 502);
    }
    const unlinked = receiptObj["cryptographically_unlinked_from_issuance"] === true;

    const matRes = await this.transport.postJson(req.livingMaterialEndpoint, req.goldenSurfaceManifestJson);
    if (matRes.statusCode !== 200) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_MATERIALIZER_HALTED",
        `Living Material gate halted surface (HTTP ${String(matRes.statusCode)})`,
        matRes.statusCode
      );
    }
    const matBody = parseJsonRecord(matRes.bodyText, "MEMBRANE_MATERIALIZER_MALFORMED", "materializer response");
    const bundleSha = matBody["bundle_sha256"];
    if (matBody["ok"] !== true || typeof bundleSha !== "string" || !SHA256_HEX_PATTERN.test(bundleSha)) {
      throw new MembraneCouplingHaltError(
        "MEMBRANE_MATERIALIZER_MALFORMED",
        "Materializer did not return verified 64-char hex bundle_sha256",
        502
      );
    }

    return {
      brokerServerName,
      calPermitted: true,
      strippedHeaderNames: rawStripped,
      redeemedSlaTier: slaTier,
      cryptographicallyUnlinked: unlinked,
      materialBundleSha256: bundleSha,
    };
  }
}
