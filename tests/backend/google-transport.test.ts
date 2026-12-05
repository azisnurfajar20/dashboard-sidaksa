import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from 'google-auth-library';
import { createGoogleSource } from '../../server/google';
import { readConfig } from '../../server/config';

const names = ['Data Kandidat', 'Data Mitra Agent', 'Data Company', 'Proses Rekrutment'];
const ranges = ["'Data Kandidat'!A1:I5", "'Data Mitra Agent'!A1:F5", "'Data Company'!A1:H5", "'Proses Rekrutment'!A1:R5"];
afterEach(() => vi.restoreAllMocks());

describe('Google production request serialization (SDK boundary, no credentials/network)', () => {
  it('sends each approved range as a repeated query parameter rather than one comma-joined value', async () => {
    const calls: { url: string; params?: Record<string, unknown>; method: string; timeout: number }[] = [];
    const transport = vi.fn(async (options: typeof calls[number]) => {
      calls.push(options);
      const url = new URL(String(options.url));
      if (url.pathname.endsWith('/values:batchGet')) return { data: { valueRanges: names.map(() => ({ values: [['header']] })) } };
      if (url.searchParams.has('ranges') || options.params?.ranges) return { data: { sheets: names.map(title => ({ properties: { title } })) } };
      return { data: { properties: { locale: 'id_ID' }, sheets: names.map(title => ({ properties: { title, gridProperties: { rowCount: 5, columnCount: 18 } } })) } };
    });
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue({ request: transport } as never);
    const config = readConfig({ GOOGLE_SPREADSHEET_ID: 'SYNTHETIC_TRANSPORT_ONLY', GOOGLE_USE_ADC: 'true' });
    await createGoogleSource(config)([]);
    const values = calls.filter(call => new URL(String(call.url)).pathname.endsWith('/values:batchGet'));
    expect(values).toHaveLength(2);
    for (const call of values) {
      const url = new URL(String(call.url));
      expect(url.searchParams.getAll('ranges')).toEqual(ranges);
      expect(url.searchParams.get('majorDimension')).toBe('ROWS');
      expect(call.method).toBe('GET');
      expect(call.timeout).toBe(6500);
    }
    const formats = calls.find(call => new URL(String(call.url)).searchParams.has('ranges') && !new URL(String(call.url)).pathname.endsWith('/values:batchGet'));
    expect(formats).toBeDefined();
    expect(new URL(String(formats!.url)).searchParams.getAll('ranges')).toEqual(ranges);
    expect(new URL(String(formats!.url)).searchParams.get('fields')).toContain('effectiveFormat(numberFormat(type,pattern))');
  });

  it.each([
    [401, 'GOOGLE_AUTH_FAILED', 1],
    [403, 'SOURCE_ACCESS_DENIED', 1],
    [404, 'SOURCE_NOT_FOUND', 1],
    [429, 'SOURCE_RATE_LIMIT', 2],
    [500, 'SOURCE_UNAVAILABLE', 2],
  ] as const)('classifies Google HTTP %i without exposing its response body', async (status, code, callsExpected) => {
    const transport = vi.fn(async () => { throw Object.assign(new Error('PRIVATE_VENDOR_RESPONSE'), { response: { status } }); });
    vi.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue({ request: transport } as never);
    const config = readConfig({ GOOGLE_SPREADSHEET_ID: 'SYNTHETIC_TRANSPORT_ONLY', GOOGLE_USE_ADC: 'true' });
    await expect(createGoogleSource(config, { sleep: async () => {} })([])).rejects.toMatchObject({ status: 503, code, message: expect.not.stringContaining('PRIVATE_VENDOR_RESPONSE') });
    expect(transport).toHaveBeenCalledTimes(callsExpected);
  });

  it('bounds the complete Sheets read and returns a timeout code', async () => {
    const stalled = new Promise(() => {});
    const request = vi.fn(() => stalled);
    const config = readConfig({ GOOGLE_SPREADSHEET_ID: 'SYNTHETIC_TRANSPORT_ONLY', GOOGLE_USE_ADC: 'true' });
    await expect(createGoogleSource(config, { request: request as never, requestBudgetMs: 20 })([])).rejects.toMatchObject({ status: 503, code: 'SOURCE_TIMEOUT' });
    expect(request).toHaveBeenCalledOnce();
  });
});
