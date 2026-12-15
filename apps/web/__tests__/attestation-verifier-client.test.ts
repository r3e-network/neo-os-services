import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupAttestation, runVerification } from '../lib/attestation-verifier-client';

const hash = '0x' + 'ab'.repeat(32);
const signal = () => new AbortController().signal;
const transport = vi.fn();
const input = {
  envelope: { label: 'example' },
  expected_attestation_hash: hash.slice(2),
  expected_app_id: 'example',
};
const body = {
  network: 'mainnet',
  attestation_hash: hash,
  verifier_input: input,
  ok: true,
  found: true,
};
const lookup = () => lookupAttestation(hash, 'mainnet', signal());

describe('attestation verifier client', () => {
  beforeEach(() => vi.stubGlobal('fetch', transport.mockReset()));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends the selected network and accepts a normalized hash from the lookup', async () => {
    transport.mockResolvedValueOnce(Response.json(body));
    const result = await lookup();
    expect(result.input).toMatchObject({
      attestation: input.envelope,
      expectedAppId: 'example',
      expectedAttestationHash: hash.slice(2),
    });
    const [path, options] = transport.mock.calls[0];
    const url = new URL(path, 'https://local.invalid');
    expect(url.searchParams.get('network')).toBe('mainnet');
    expect(url.searchParams.get('attestation_hash')).toBe(hash);
    expect(options.cache).toBe('no-store');
  });

  it.each([
    { ...body, network: 'testnet' },
    { ...body, attestation_hash: '0x' + '00'.repeat(32) },
    { ...body, verifier_input: { ...input, expected_attestation_hash: '00'.repeat(32) } },
    { ...body, found: false, ok: false, partial: true, verifier_input: null },
    { ...body, found: true, verifier_input: null, onchain_feed_matches: [] },
  ])('stops before verification for a mismatched or incomplete lookup', async (data) => {
    transport.mockResolvedValueOnce(Response.json(data));
    await expect(lookup()).rejects.toThrow(/Try again/);
  });

  it('separates confirmed misses, records without envelopes, and a partial lookup with evidence', async () => {
    transport
      .mockResolvedValueOnce(Response.json({ ...body, found: false, verifier_input: null }))
      .mockResolvedValueOnce(
        Response.json({
          ...body,
          partial: true,
          ok: false,
          verifier_input: null,
          onchain_feed_matches: [{ pair: 'NEO-USD' }],
        })
      )
      .mockResolvedValueOnce(Response.json({ ...body, partial: true, ok: false }));
    expect(await lookup()).toMatchObject({
      input: null,
      message: expect.stringContaining('No match'),
    });
    expect(await lookup()).toMatchObject({
      input: null,
      message: expect.stringContaining('Operation logs unavailable'),
    });
    expect(await lookup()).toMatchObject({
      input: { attestation: input.envelope },
      message: expect.stringContaining('feed index'),
    });
  });

  it('does not dispatch invalid hashes or cancelled reads', async () => {
    await expect(lookupAttestation('00', 'mainnet', signal())).rejects.toThrow(/32-byte/);
    await expect(lookupAttestation(hash, 'mainnet', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('cancels an obsolete response during body read and releases a stalled response on timeout', async () => {
    vi.useFakeTimers();
    transport.mockImplementation(async (_path: string, options: RequestInit) => ({
      json: () =>
        new Promise((_resolve, reject) =>
          options.signal!.addEventListener('abort', () => reject(options.signal!.reason), {
            once: true,
          })
        ),
    }));
    const controller = new AbortController();
    const cancelled = lookupAttestation(hash, 'mainnet', controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
    const rejected = expect(lookup()).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(12000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    transport.mockResolvedValueOnce(Response.json(body));
    expect((await lookup()).input?.expectedAppId).toBe('example');
  });

  it('sends one copy of large envelopes while preserving expected hashes and negative reports', async () => {
    const envelope = { attestation_document: 'A'.repeat(160 * 1024) };
    const report = { full_attestation_ok: false, ok: false };
    transport.mockResolvedValueOnce(Response.json(report, { status: 400 }));
    expect(
      await runVerification({ attestation: envelope, expectedAttestationHash: hash }, signal())
    ).toEqual(report);
    const request = transport.mock.calls[0][1];
    expect(Buffer.byteLength(request.body)).toBeLessThan(256 * 1024);
    expect(JSON.parse(request.body)).toEqual({
      envelope,
      expected_attestation_hash: hash,
      expected_onchain_attestation_hash: hash,
    });
  });

  it('makes transport failures actionable without treating them as completed reports', async () => {
    transport
      .mockResolvedValueOnce(Response.json({}, { status: 429 }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({}, { status: 413 }))
      .mockResolvedValueOnce(new Response('bad json'));
    await expect(lookup()).rejects.toThrow(/limit/);
    await expect(lookup()).rejects.toThrow(/unavailable/);
    await expect(runVerification({ attestation: {} }, signal())).rejects.toThrow(/too large/);
    await expect(lookup()).rejects.toThrow(/Invalid service response/);
  });
});
