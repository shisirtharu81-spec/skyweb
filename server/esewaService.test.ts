import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  ESEWA_ENDPOINTS,
  ESEWA_SIGNED_FIELD_NAMES,
  buildEsewaPaymentForm,
  decodeEsewaCallbackData,
  formatEsewaAmount,
  generateEsewaTransactionUuid,
  isEsewaTerminalFailureStatus,
  normalizeEsewaMode,
  parseEsewaAmount,
  signEsewaV2Message,
  validateEsewaEnv,
  verifyEsewaCallbackSignature,
  verifyEsewaTransactionStatus,
} from './esewaService.ts';

const SANDBOX_SECRET = '8gBm/:&EnhH.1/q';

test('normalizeEsewaMode, formatEsewaAmount, and parseEsewaAmount handle eSewa formats safely', () => {
  assert.equal(normalizeEsewaMode('production'), 'production');
  assert.equal(normalizeEsewaMode('PRODUCTION'), 'production');
  assert.equal(normalizeEsewaMode('sandbox'), 'sandbox');
  assert.equal(normalizeEsewaMode(undefined), 'sandbox');

  assert.equal(formatEsewaAmount(500), '500');
  assert.equal(formatEsewaAmount(500.5), '500.50');
  assert.equal(formatEsewaAmount(499.999), '500');
  assert.throws(() => formatEsewaAmount(0));
  assert.throws(() => formatEsewaAmount(-10));

  assert.equal(parseEsewaAmount('1,200.50'), 1200.5);
  assert.equal(parseEsewaAmount(500), 500);
  assert.ok(Number.isNaN(parseEsewaAmount('')));
  assert.ok(Number.isNaN(parseEsewaAmount(null)));
});

test('signEsewaV2Message matches official eSewa v2 HMAC-SHA256 Base64 signature', () => {
  // Known eSewa v2 documentation vector
  const sig = signEsewaV2Message({
    totalAmount: '110',
    transactionUuid: '241028',
    productCode: 'EPAYTEST',
    secretKey: SANDBOX_SECRET,
  });
  assert.equal(sig, 'i94zsd3oXF6ZsSr/kGqT4sSzYQzjj1W/waxjWyRwaME=');
});

test('buildEsewaPaymentForm builds signed sandbox and production form payloads', () => {
  const txUuid = generateEsewaTransactionUuid();
  assert.match(txUuid, /^VLX-\d+-[A-F0-9]{8}$/);

  const sandbox = buildEsewaPaymentForm({
    config: {
      merchantCode: 'EPAYTEST',
      secretKey: SANDBOX_SECRET,
      mode: 'sandbox',
    },
    amountNpr: 450,
    transactionUuid: txUuid,
    successUrl: 'https://example.com/api/payments/esewa/callback/success',
    failureUrl: 'https://example.com/api/payments/esewa/callback/failure',
  });

  assert.equal(sandbox.actionUrl, ESEWA_ENDPOINTS.sandbox.formUrl);
  assert.equal(sandbox.formFields.amount, '450');
  assert.equal(sandbox.formFields.tax_amount, '0');
  assert.equal(sandbox.formFields.total_amount, '450');
  assert.equal(sandbox.formFields.product_code, 'EPAYTEST');
  assert.equal(sandbox.formFields.signed_field_names, ESEWA_SIGNED_FIELD_NAMES);
  assert.equal(
    sandbox.formFields.signature,
    signEsewaV2Message({
      totalAmount: '450',
      transactionUuid: txUuid,
      productCode: 'EPAYTEST',
      secretKey: SANDBOX_SECRET,
    })
  );

  const prod = buildEsewaPaymentForm({
    config: {
      merchantCode: 'PROD_MERCH',
      secretKey: 'super-secret',
      mode: 'production',
    },
    amountNpr: 1000,
    taxAmountNpr: 130,
    transactionUuid: 'VLX-PROD-1',
    successUrl: 'https://example.com/ok',
    failureUrl: 'https://example.com/fail',
  });
  assert.equal(prod.actionUrl, ESEWA_ENDPOINTS.production.formUrl);
  assert.equal(prod.formFields.total_amount, '1130');
});

test('decodeEsewaCallbackData and verifyEsewaCallbackSignature handle standard, URL-safe, and tampered payloads', () => {
  const payload = {
    transaction_code: '000AWEO',
    status: 'COMPLETE',
    total_amount: '500.0',
    transaction_uuid: 'VLX-TEST-1',
    product_code: 'EPAYTEST',
    signed_field_names: 'transaction_code,status,total_amount,transaction_uuid,product_code,signed_field_names',
  };
  const message =
    'transaction_code=000AWEO,status=COMPLETE,total_amount=500.0,transaction_uuid=VLX-TEST-1,product_code=EPAYTEST,signed_field_names=transaction_code,status,total_amount,transaction_uuid,product_code,signed_field_names';
  const signature = crypto
    .createHmac('sha256', SANDBOX_SECRET)
    .update(message, 'utf8')
    .digest('base64');
  const signedPayload = { ...payload, signature };

  const b64 = Buffer.from(JSON.stringify(signedPayload), 'utf8').toString('base64');
  const urlSafe = b64.replace(/\+/g, '-').replace(/\//g, '_');

  const decoded = decodeEsewaCallbackData(b64);
  assert.ok(decoded);
  assert.equal(verifyEsewaCallbackSignature(decoded, SANDBOX_SECRET), true);

  const decodedUrlSafe = decodeEsewaCallbackData(urlSafe);
  assert.ok(decodedUrlSafe);
  assert.equal(verifyEsewaCallbackSignature(decodedUrlSafe, SANDBOX_SECRET), true);

  // Tampered amount must fail
  assert.equal(verifyEsewaCallbackSignature({ ...decoded, total_amount: '1.0' }, SANDBOX_SECRET), false);
  // Wrong secret must fail
  assert.equal(verifyEsewaCallbackSignature(decoded, 'wrong-secret'), false);
  // Invalid base64 / JSON
  assert.equal(decodeEsewaCallbackData('not-json@@@'), null);
  assert.equal(decodeEsewaCallbackData(''), null);
});

test('verifyEsewaTransactionStatus checks COMPLETE status, amount, UUID, and merchant code', async () => {
  const cfg = { merchantCode: 'EPAYTEST', secretKey: SANDBOX_SECRET, mode: 'sandbox' as const };

  const ok = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-OK-1',
    expectedAmountNpr: 1200,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          product_code: 'EPAYTEST',
          transaction_uuid: 'VLX-OK-1',
          total_amount: '1,200.0',
          status: 'COMPLETE',
          ref_id: 'REF9988',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  assert.equal(ok.verified, true);
  assert.equal(ok.status, 'COMPLETE');
  assert.equal(ok.refId, 'REF9988');

  const amountMismatch = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-AMT-1',
    expectedAmountNpr: 1200,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          product_code: 'EPAYTEST',
          transaction_uuid: 'VLX-AMT-1',
          total_amount: '120.0',
          status: 'COMPLETE',
        }),
        { status: 200 }
      ),
  });
  assert.equal(amountMismatch.verified, false);
  assert.equal(amountMismatch.status, 'AMOUNT_MISMATCH');

  const uuidMismatch = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-UUID-1',
    expectedAmountNpr: 500,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          product_code: 'EPAYTEST',
          transaction_uuid: 'VLX-OTHER',
          total_amount: '500',
          status: 'COMPLETE',
        }),
        { status: 200 }
      ),
  });
  assert.equal(uuidMismatch.verified, false);
  assert.equal(uuidMismatch.status, 'UUID_MISMATCH');

  const merchMismatch = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-MERCH-1',
    expectedAmountNpr: 500,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          product_code: 'OTHER_MERCHANT',
          transaction_uuid: 'VLX-MERCH-1',
          total_amount: '500',
          status: 'COMPLETE',
        }),
        { status: 200 }
      ),
  });
  assert.equal(merchMismatch.verified, false);
  assert.equal(merchMismatch.status, 'MERCHANT_MISMATCH');

  const pending = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-PEND-1',
    expectedAmountNpr: 500,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          product_code: 'EPAYTEST',
          transaction_uuid: 'VLX-PEND-1',
          total_amount: '500',
          status: 'PENDING',
        }),
        { status: 200 }
      ),
  });
  assert.equal(pending.verified, false);
  assert.equal(pending.status, 'PENDING');

  const netErr = await verifyEsewaTransactionStatus({
    config: cfg,
    transactionUuid: 'VLX-NET-1',
    expectedAmountNpr: 500,
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    },
  });
  assert.equal(netErr.verified, false);
  assert.equal(netErr.status, 'NETWORK_ERROR');

  assert.equal(isEsewaTerminalFailureStatus('CANCELED'), true);
  assert.equal(isEsewaTerminalFailureStatus('AMOUNT_MISMATCH'), true);
  assert.equal(isEsewaTerminalFailureStatus('PENDING'), false);
  assert.equal(isEsewaTerminalFailureStatus('COMPLETE'), false);
});

test('validateEsewaEnv strictly validates env vars without fabricating credentials', () => {
  const missingBoth = validateEsewaEnv({});
  assert.equal(missingBoth.configured, false);
  assert.equal(missingBoth.mode, 'sandbox');
  assert.equal(missingBoth.modeValid, true);
  assert.deepEqual(missingBoth.missingVars, ['ESEWA_MERCHANT_CODE', 'ESEWA_SECRET_KEY']);
  assert.ok(missingBoth.error);

  const partial = validateEsewaEnv({
    ESEWA_MERCHANT_CODE: 'EPAYTEST',
    ESEWA_MODE: 'sandbox',
  });
  assert.equal(partial.configured, false);
  assert.deepEqual(partial.missingVars, ['ESEWA_SECRET_KEY']);

  const badMode = validateEsewaEnv({
    ESEWA_MERCHANT_CODE: 'EPAYTEST',
    ESEWA_SECRET_KEY: SANDBOX_SECRET,
    ESEWA_MODE: 'staging',
  });
  assert.equal(badMode.configured, false);
  assert.equal(badMode.modeValid, false);
  assert.match(badMode.error || '', /Invalid ESEWA_MODE/);

  const validProd = validateEsewaEnv({
    ESEWA_MERCHANT_CODE: 'PROD_MERCH',
    ESEWA_SECRET_KEY: 'prod-secret',
    ESEWA_MODE: 'production',
  });
  assert.equal(validProd.configured, true);
  assert.equal(validProd.mode, 'production');
  assert.equal(validProd.modeValid, true);
  assert.deepEqual(validProd.missingVars, []);
  assert.equal(validProd.error, null);
});
