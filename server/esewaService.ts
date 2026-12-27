import crypto from 'node:crypto';

export type EsewaMode = 'sandbox' | 'production';

export interface EsewaRuntimeConfig {
  merchantCode: string;
  secretKey: string;
  mode: EsewaMode;
}

export interface EsewaEndpoints {
  formUrl: string;
  statusCheckUrl: string;
}

export interface EsewaFormFields {
  amount: string;
  tax_amount: string;
  total_amount: string;
  transaction_uuid: string;
  product_code: string;
  product_service_charge: string;
  product_delivery_charge: string;
  success_url: string;
  failure_url: string;
  signed_field_names: string;
  signature: string;
}

export interface EsewaCallbackPayload {
  transaction_code?: string;
  status?: string;
  total_amount?: string | number;
  transaction_uuid?: string;
  product_code?: string;
  signed_field_names?: string;
  signature?: string;
}

export interface EsewaStatusCheckResponse {
  product_code?: string;
  transaction_uuid?: string;
  total_amount?: number | string;
  status?: string;
  ref_id?: string | null;
}

export const ESEWA_ENDPOINTS: Record<EsewaMode, EsewaEndpoints> = {
  sandbox: {
    formUrl: 'https://rc-epay.esewa.com.np/api/epay/main/v2/form',
    statusCheckUrl: 'https://rc.esewa.com.np/api/epay/transaction/status/',
  },
  production: {
    formUrl: 'https://epay.esewa.com.np/api/epay/main/v2/form',
    statusCheckUrl: 'https://epay.esewa.com.np/api/epay/transaction/status/',
  },
};

export const ESEWA_SIGNED_FIELD_NAMES = 'total_amount,transaction_uuid,product_code';

export function normalizeEsewaMode(raw: unknown): EsewaMode {
  return String(raw || '').trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
}

export function getEsewaEndpoints(mode: EsewaMode): EsewaEndpoints {
  return mode === 'production' ? ESEWA_ENDPOINTS.production : ESEWA_ENDPOINTS.sandbox;
}

export interface EsewaEnvValidation {
  configured: boolean;
  mode: EsewaMode;
  modeValid: boolean;
  missingVars: string[];
  warnings: string[];
  error: string | null;
}

/**
 * Validates eSewa environment variables strictly without inventing merchant codes or secret keys.
 */
export function validateEsewaEnv(env: NodeJS.ProcessEnv = process.env): EsewaEnvValidation {
  const merchantCode = (env.ESEWA_MERCHANT_CODE || '').trim();
  const secretKey = (env.ESEWA_SECRET_KEY || '').trim();
  const rawMode = (env.ESEWA_MODE || '').trim().toLowerCase();

  const missingVars: string[] = [];
  const warnings: string[] = [];

  if (!merchantCode) missingVars.push('ESEWA_MERCHANT_CODE');
  if (!secretKey) missingVars.push('ESEWA_SECRET_KEY');

  const modeValid = rawMode === '' || rawMode === 'sandbox' || rawMode === 'production';
  const mode: EsewaMode = rawMode === 'production' ? 'production' : 'sandbox';

  if (rawMode === '') {
    warnings.push('ESEWA_MODE is unset; defaulting to sandbox mode.');
  } else if (!modeValid) {
    warnings.push(
      `Invalid ESEWA_MODE "${rawMode}". Expected "sandbox" or "production".`
    );
  }

  let error: string | null = null;
  if (!modeValid) {
    error = `Invalid ESEWA_MODE "${rawMode}". Set ESEWA_MODE to "sandbox" or "production".`;
  } else if (missingVars.length > 0 && missingVars.length < 2) {
    error = `Incomplete eSewa configuration. Missing: ${missingVars.join(', ')}.`;
  } else if (missingVars.length === 2) {
    error = 'eSewa gateway credentials are not configured (ESEWA_MERCHANT_CODE, ESEWA_SECRET_KEY).';
  }

  return {
    configured: Boolean(merchantCode && secretKey && modeValid),
    mode,
    modeValid,
    missingVars,
    warnings,
    error,
  };
}

/**
 * Formats an NPR amount safely to a canonical decimal string matching eSewa v2 expectations.
 * Whole rupee amounts are formatted without trailing decimals ("500"), fractional amounts with 2 decimals ("500.50").
 */
export function formatEsewaAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('eSewa amount must be a positive number.');
  }
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

/**
 * Parses numeric amount strings returned by eSewa (which may include commas, e.g. "1,200.0").
 */
export function parseEsewaAmount(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw !== 'string') return NaN;
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return NaN;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function generateEsewaTransactionUuid(): string {
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `VLX-${Date.now()}-${random}`;
}

/**
 * Generates the official eSewa ePay v2 HMAC-SHA256 Base64 signature over:
 * `total_amount=<total_amount>,transaction_uuid=<transaction_uuid>,product_code=<product_code>`
 */
export function signEsewaV2Message(params: {
  totalAmount: string | number;
  transactionUuid: string;
  productCode: string;
  secretKey: string;
}): string {
  const totalAmountStr =
    typeof params.totalAmount === 'number'
      ? formatEsewaAmount(params.totalAmount)
      : String(params.totalAmount).trim();
  const message = `total_amount=${totalAmountStr},transaction_uuid=${params.transactionUuid.trim()},product_code=${params.productCode.trim()}`;
  return crypto.createHmac('sha256', params.secretKey).update(message, 'utf8').digest('base64');
}

/**
 * Builds the signed form payload that the browser POSTs directly to eSewa v2.
 */
export function buildEsewaPaymentForm(params: {
  config: EsewaRuntimeConfig;
  amountNpr: number;
  taxAmountNpr?: number;
  serviceChargeNpr?: number;
  deliveryChargeNpr?: number;
  transactionUuid: string;
  successUrl: string;
  failureUrl: string;
}): {
  actionUrl: string;
  formFields: EsewaFormFields;
} {
  const merchantCode = params.config.merchantCode.trim();
  const secretKey = params.config.secretKey.trim();
  if (!merchantCode || !secretKey) {
    throw new Error('eSewa merchant code and secret key must be configured on the server.');
  }

  const baseAmount = Math.round(params.amountNpr * 100) / 100;
  const tax = Math.round((params.taxAmountNpr ?? 0) * 100) / 100;
  const service = Math.round((params.serviceChargeNpr ?? 0) * 100) / 100;
  const delivery = Math.round((params.deliveryChargeNpr ?? 0) * 100) / 100;
  const total = Math.round((baseAmount + tax + service + delivery) * 100) / 100;

  if (!Number.isFinite(baseAmount) || baseAmount <= 0 || !Number.isFinite(total) || total <= 0) {
    throw new Error('eSewa payment total must be greater than zero NPR.');
  }

  const amountStr = formatEsewaAmount(baseAmount);
  const totalStr = formatEsewaAmount(total);
  const taxStr = tax === 0 ? '0' : formatEsewaAmount(tax);
  const serviceStr = service === 0 ? '0' : formatEsewaAmount(service);
  const deliveryStr = delivery === 0 ? '0' : formatEsewaAmount(delivery);

  const signature = signEsewaV2Message({
    totalAmount: totalStr,
    transactionUuid: params.transactionUuid,
    productCode: merchantCode,
    secretKey,
  });

  const { formUrl } = getEsewaEndpoints(params.config.mode);

  return {
    actionUrl: formUrl,
    formFields: {
      amount: amountStr,
      tax_amount: taxStr,
      total_amount: totalStr,
      transaction_uuid: params.transactionUuid,
      product_code: merchantCode,
      product_service_charge: serviceStr,
      product_delivery_charge: deliveryStr,
      success_url: params.successUrl,
      failure_url: params.failureUrl,
      signed_field_names: ESEWA_SIGNED_FIELD_NAMES,
      signature,
    },
  };
}

/**
 * Safely decodes the Base64 `data` query parameter returned by eSewa v2 success callbacks.
 */
export function decodeEsewaCallbackData(rawBase64: unknown): EsewaCallbackPayload | null {
  if (typeof rawBase64 !== 'string') return null;
  const cleaned = rawBase64.trim();
  if (!cleaned || cleaned.length > 8192) return null;
  try {
    // Support both standard base64 and URL-safe base64 (and spaces turned from '+')
    const normalized = cleaned.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
    const jsonText = Buffer.from(normalized, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as EsewaCallbackPayload;
  } catch {
    return null;
  }
}

/**
 * Timing-safely verifies the HMAC-SHA256 signature inside an eSewa v2 callback payload.
 */
export function verifyEsewaCallbackSignature(
  payload: EsewaCallbackPayload,
  secretKey: string
): boolean {
  if (!secretKey.trim() || !payload.signature || !payload.signed_field_names) return false;
  const fieldNames = String(payload.signed_field_names)
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  if (fieldNames.length === 0) return false;

  const record = payload as Record<string, unknown>;
  const message = fieldNames
    .map((name) => {
      const val = record[name];
      return `${name}=${val === undefined || val === null ? '' : String(val)}`;
    })
    .join(',');

  const expected = crypto.createHmac('sha256', secretKey).update(message, 'utf8').digest('base64');
  const providedBuf = Buffer.from(String(payload.signature).trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length || expectedBuf.length === 0) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Performs server-side verification against eSewa's official Transaction Status Check API.
 * Never trusts the browser callback alone.
 */
export async function verifyEsewaTransactionStatus(params: {
  config: EsewaRuntimeConfig;
  transactionUuid: string;
  expectedAmountNpr: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  verified: boolean;
  status: string;
  refId: string | null;
  raw?: EsewaStatusCheckResponse;
  error?: string;
}> {
  const merchantCode = params.config.merchantCode.trim();
  if (!merchantCode) {
    return {
      verified: false,
      status: 'CONFIG_ERROR',
      refId: null,
      error: 'eSewa merchant code is not configured.',
    };
  }

  const { statusCheckUrl } = getEsewaEndpoints(params.config.mode);
  const amountStr = formatEsewaAmount(params.expectedAmountNpr);
  const url = new URL(statusCheckUrl);
  url.searchParams.set('product_code', merchantCode);
  url.searchParams.set('total_amount', amountStr);
  url.searchParams.set('transaction_uuid', params.transactionUuid);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? 10_000);
  const fetchFn = params.fetchImpl || fetch;

  try {
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        verified: false,
        status: `HTTP_${res.status}`,
        refId: null,
        error: `eSewa status check returned HTTP ${res.status}.`,
      };
    }

    const data = (await res.json()) as EsewaStatusCheckResponse;
    const remoteStatus = String(data.status || '').trim().toUpperCase();
    const remoteAmount = parseEsewaAmount(data.total_amount);
    const remoteUuid = String(data.transaction_uuid || '').trim();
    const remoteProduct = String(data.product_code || '').trim();

    if (remoteStatus !== 'COMPLETE') {
      return {
        verified: false,
        status: remoteStatus || 'UNKNOWN',
        refId: data.ref_id ? String(data.ref_id) : null,
        raw: data,
        error: `eSewa payment status is "${remoteStatus || 'UNKNOWN'}" (expected COMPLETE).`,
      };
    }

    if (remoteUuid && remoteUuid !== params.transactionUuid) {
      return {
        verified: false,
        status: 'UUID_MISMATCH',
        refId: null,
        raw: data,
        error: 'Transaction UUID mismatch from eSewa status check.',
      };
    }

    if (remoteProduct && remoteProduct !== merchantCode) {
      return {
        verified: false,
        status: 'MERCHANT_MISMATCH',
        refId: null,
        raw: data,
        error: 'Merchant product code mismatch from eSewa status check.',
      };
    }

    const expectedRounded = Math.round(params.expectedAmountNpr * 100) / 100;
    if (!Number.isFinite(remoteAmount) || Math.abs(remoteAmount - expectedRounded) > 0.001) {
      return {
        verified: false,
        status: 'AMOUNT_MISMATCH',
        refId: null,
        raw: data,
        error: `Verified eSewa amount (${remoteAmount}) does not match expected NPR ${expectedRounded}.`,
      };
    }

    return {
      verified: true,
      status: 'COMPLETE',
      refId: data.ref_id ? String(data.ref_id) : null,
      raw: data,
    };
  } catch (err) {
    return {
      verified: false,
      status: 'NETWORK_ERROR',
      refId: null,
      error: err instanceof Error ? err.message : 'Unable to reach eSewa verification server.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function isEsewaTerminalFailureStatus(status: string): boolean {
  const normalized = String(status || '').trim().toUpperCase();
  return (
    normalized === 'CANCELED' ||
    normalized === 'CANCELLED' ||
    normalized === 'FULL_REFUND' ||
    normalized === 'PARTIAL_REFUND' ||
    normalized === 'NOT_FOUND' ||
    normalized === 'AMBIGUOUS' ||
    normalized === 'AMOUNT_MISMATCH' ||
    normalized === 'UUID_MISMATCH' ||
    normalized === 'MERCHANT_MISMATCH'
  );
}
