import { describe, expect, it } from 'vitest';
import type { Application, Partner } from '../../shared/contracts';
import { normalizeWorkbook } from '../../server/domain/normalize';
import { overview } from '../../server/domain/query';
import { syntheticWorkbook } from './fixture';

describe('Overview distributions', () => {
  it('counts company rows by country and status independently from application filters', () => {
    const snapshot = normalizeWorkbook(syntheticWorkbook());
    const company = snapshot.companies[0]!;
    snapshot.companies = [
      company,
      { ...company, status: ' non-aktif ', industry: 'Hotel' },
      { ...company, status: 'null', industry: '' },
      { ...company, country: 'Jepang', status: 'Aktif', industry: 'Kapal Pesiar' },
      { ...company, country: '', status: 'Perlu Ditinjau', industry: 'Restaurant & Hotel' },
    ];
    const data = overview(snapshot, { q: 'nothing-matches' });
    expect(data.distributions.companyCountries).toEqual({
      total: 5,
      statuses: ['Aktif', 'Non Aktif', 'Belum diisi', 'Perlu Ditinjau'],
      rows: [
        { country: 'ID', total: 3, values: [1, 1, 1, 0] },
        { country: 'Belum diisi', total: 1, values: [0, 0, 0, 1] },
        { country: 'Jepang', total: 1, values: [1, 0, 0, 0] },
      ],
    });
    expect(data.distributions.companyIndustries.map(({ label, value }) => [label, value])).toEqual([
      ['Hotel', 2], ['Belum diisi', 1], ['Kapal Pesiar', 1], ['Restaurant & Hotel', 1],
    ]);
    expect(data.distributions.recruitmentStages).toEqual([]);
    expect(data.distributions.agentInterview).toMatchObject({ total: 0, missing: 0 });
  });

  it('keeps one recruitment stage per application and excludes empty results from the denominators', () => {
    const snapshot = normalizeWorkbook(syntheticWorkbook());
    const application = snapshot.applications[0]!;
    const blank: Application = { ...application, stage: 'Daftar', status: '', agentInterviewResult: '', userInterviewResult: '', finalResult: '' };
    snapshot.applications = [
      { ...blank, status: ' hired ', finalResult: 'Lolos' },
      { ...blank, status: 'Completed', finalResult: 'Lolos' },
      { ...blank, finalResult: 'Tidak Lolos', agentInterviewResult: 'Lolos' },
      { ...blank, userInterviewResult: 'Tidak Lolos', agentInterviewResult: 'Pending' },
      { ...blank, agentInterviewResult: 'Tidak Lolos', userInterviewResult: 'NULL' },
      blank,
    ];
    const data = overview(snapshot).distributions;
    expect(data.recruitmentStages.map(({ label, value }) => [label, value])).toEqual([
      ['Hired', 1], ['Lolos Seleksi Akhir', 1], ['Seleksi Akhir', 1],
      ['Interview User', 1], ['Interview Agent', 1], ['Terdaftar', 1],
    ]);
    expect(data.agentInterview).toMatchObject({ total: 3, missing: 3, slices: [
      { label: 'Lolos', value: 1 }, { label: 'Tidak Lolos', value: 1 }, { label: 'Pending', value: 1 },
    ] });
    expect(data.userInterview).toMatchObject({ total: 1, missing: 5 });
    expect(data.finalSelection).toMatchObject({ total: 3, missing: 3, slices: [
      { label: 'Lolos', value: 2, filter: { finalResult: 'Lolos' } }, { label: 'Tidak Lolos', value: 1 },
    ] });
    const filtered = overview(snapshot, { finalResult: 'Lolos' }).distributions;
    expect(filtered.finalSelection).toMatchObject({ total: 2, missing: 0 });
    expect(filtered.recruitmentStages).toHaveLength(2);
    expect(filtered.agentInterview).toMatchObject({ total: 0, missing: 2 });
  });

  it('uses mapped agent IDs, groups agents outside the top three, and exposes only exact drill-downs', () => {
    const snapshot = normalizeWorkbook(syntheticWorkbook());
    const sample = snapshot.applications[0]!;
    const agent = snapshot.agents[0]!;
    snapshot.agents = ['A', 'B', 'C', 'D'].map((name): Partner => ({ ...agent, id: name, name }));
    snapshot.applications = [
      { ...sample, agentId: 'A', agent: 'A', workBase: 'LAND BASE' },
      { ...sample, agentId: 'A', agent: 'Alias A', workBase: 'Land Base' },
      { ...sample, agentId: 'B', agent: 'B', workBase: 'SEA BASE' },
      { ...sample, agentId: 'C', agent: 'C', workBase: 'Kombinasi' },
      { ...sample, agentId: 'D', agent: 'D', workBase: '' },
      { ...sample, agentId: null, agent: 'Unknown', workBase: 'SEA BASE' },
    ];
    const { agents, workBases } = overview(snapshot).distributions;
    expect(agents).toEqual([
      { id: 'agent:A', label: 'A', value: 2 },
      { id: 'agent:B', label: 'B', value: 1, filter: { agent: 'B' } },
      { id: 'agent:C', label: 'C', value: 1, filter: { agent: 'C' } },
      { id: 'other-agents', label: 'Lainnya', value: 1 },
      { id: 'unmapped-agents', label: 'Agen belum terpetakan', value: 1 },
    ]);
    expect(workBases).toEqual(expect.arrayContaining([
      { id: 'Land Base', label: 'Land Base', value: 2 },
      { id: 'Sea Base', label: 'Sea Base', value: 2, filter: { workBase: 'SEA BASE' } },
      { id: 'Kombinasi', label: 'Kombinasi', value: 1, filter: { workBase: 'Kombinasi' } },
      { id: 'Belum diisi', label: 'Belum diisi', value: 1, filter: { workBase: '__empty__' } },
    ]));
    const filtered = overview(snapshot, { workBase: 'SEA BASE' }).distributions;
    expect(filtered.agents.map(item => item.value)).toEqual([1, 1]);
    expect(filtered.workBases.map(item => item.value)).toEqual([2]);
  });
});
