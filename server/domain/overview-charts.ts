import type {
  Application, CompanyCountryChart, OverviewDistributions, OverviewOutcome,
  OverviewSlice, Partner,
} from '../../shared/contracts.js';

const missingLabel = 'Belum diisi';
const unrecorded = (value: string | undefined) => {
  const label = value?.trim() ?? '';
  return /^(null|belum diisi)$/i.test(label) ? '' : label;
};
const compare = (a: string, b: string) => a.localeCompare(b, 'id');
const byVolume = (a: OverviewSlice, b: OverviewSlice) => b.value - a.value || compare(a.label, b.label) || compare(a.id, b.id);

function countBy<T>(rows: readonly T[], labelFor: (row: T) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = labelFor(row);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

function slices(counts: Map<string, number>): OverviewSlice[] {
  return [...counts].map(([label, value]) => ({ id: label, label, value }));
}

function partnershipStatus(value: string) {
  const status = unrecorded(value);
  switch (status.toLowerCase().replace(/[\s-]+/g, '')) {
    case 'aktif': return 'Aktif';
    case 'nonaktif': return 'Non Aktif';
    case '': return missingLabel;
    default: return status;
  }
}

function companyCountries(companies: readonly Partner[]): CompanyCountryChart {
  const statusSet = new Set(['Aktif', 'Non Aktif', missingLabel]);
  const countries = new Map<string, Map<string, number>>();
  for (const company of companies) {
    const country = unrecorded(company.country) || missingLabel;
    const status = partnershipStatus(company.status);
    statusSet.add(status);
    const counts = countries.get(country) ?? new Map<string, number>();
    counts.set(status, (counts.get(status) ?? 0) + 1);
    countries.set(country, counts);
  }
  const statuses = [...statusSet];
  const rows = [...countries].map(([country, counts]) => ({
    country,
    values: statuses.map(status => counts.get(status) ?? 0),
    total: [...counts.values()].reduce((sum, value) => sum + value, 0),
  })).sort((a, b) => b.total - a.total || compare(a.country, b.country));
  return { statuses, rows, total: companies.length };
}

const resultLabels = new Map([
  ['lolos', 'Lolos'], ['tidak lolos', 'Tidak Lolos'], ['pending', 'Pending'],
]);
function resultLabel(value: string) {
  const label = unrecorded(value);
  return resultLabels.get(label.toLowerCase().replace(/\s+/g, ' ')) ?? label;
}

function withFilter(
  items: OverviewSlice[],
  rows: readonly Application[],
  field: 'workBase' | 'finalResult',
  labelFor: (row: Application) => string,
) {
  const sourceValues = new Map<string, Set<string>>();
  for (const row of rows) {
    const label = labelFor(row);
    // The application's existing exact-match filter can only express one source value.
    const values = sourceValues.get(label) ?? new Set<string>();
    values.add(row[field].trim() ? row[field] : '__empty__');
    sourceValues.set(label, values);
  }
  return items.map(item => {
    const values = sourceValues.get(item.label);
    return values?.size === 1 ? { ...item, filter: { [field]: [...values][0] } } : item;
  });
}

function outcomes(rows: readonly Application[], field: 'agentInterviewResult' | 'userInterviewResult' | 'finalResult'): OverviewOutcome {
  const labelFor = (a: Application) => resultLabel(a[field]);
  const counts = countBy(rows, labelFor);
  const missing = counts.get('') ?? 0;
  counts.delete('');
  const order = [...resultLabels.values()];
  const rank = (label: string) => order.includes(label) ? order.indexOf(label) : order.length;
  const sorted = slices(counts).sort((a, b) => rank(a.label) - rank(b.label) || byVolume(a, b));
  return {
    slices: field === 'finalResult' ? withFilter(sorted, rows, field, labelFor) : sorted,
    total: rows.length - missing,
    missing,
    ...(field === 'finalResult' && missing && rows.every(a => unrecorded(a.finalResult) || !a.finalResult.trim())
      ? { missingFilter: { finalResult: '__empty__' } } : {}),
  };
}

const stages = ['Hired', 'Lolos Seleksi Akhir', 'Seleksi Akhir', 'Interview User', 'Interview Agent', 'Terdaftar', 'Tahap belum tercatat'];
function recruitmentStage(a: Application) {
  const status = unrecorded(a.status).toLowerCase();
  const finalResult = resultLabel(a.finalResult);
  if (status === 'hired' || finalResult.toLowerCase() === 'hired') return 'Hired';
  if (finalResult === 'Lolos') return 'Lolos Seleksi Akhir';
  if (finalResult || a.stage === 'Seleksi akhir') return 'Seleksi Akhir';
  if (a.stage === 'Interview user' || /^(interview user|user interview)$/.test(status) || resultLabel(a.userInterviewResult)) return 'Interview User';
  if (a.stage === 'Interview agen' || /^(interview agen|interview agent|agent interview)$/.test(status) || resultLabel(a.agentInterviewResult)) return 'Interview Agent';
  if (a.stage === 'Daftar' || /^(registered|terdaftar)$/.test(status) || a.appliedAt.precision !== 'empty') return 'Terdaftar';
  return 'Tahap belum tercatat';
}

function workBase(a: Application) {
  const label = unrecorded(a.workBase);
  switch (label.toLowerCase()) {
    case 'land base': return 'Land Base';
    case 'sea base': return 'Sea Base';
    default: return label || missingLabel;
  }
}

function agentDistribution(rows: readonly Application[], agents: readonly Partner[]): OverviewSlice[] {
  const masterNames = new Map(agents.map(agent => [agent.id, agent.name.trim()]));
  const groups = new Map<string, { label: string; value: number; firstAlias: string; mixedAliases: boolean }>();
  let unmapped = 0;
  for (const row of rows) {
    const name = row.agentId ? masterNames.get(row.agentId) : undefined;
    if (!row.agentId || !name) { unmapped++; continue; }
    const group = groups.get(row.agentId) ?? { label: name, value: 0, firstAlias: row.agent, mixedAliases: false };
    group.value++;
    group.mixedAliases ||= group.firstAlias !== row.agent;
    groups.set(row.agentId, group);
  }
  const sorted = [...groups].map(([id, group]): OverviewSlice => ({
    id: 'agent:' + id,
    label: group.label,
    value: group.value,
    ...(!group.mixedAliases && group.firstAlias.trim() ? { filter: { agent: group.firstAlias } } : {}),
  })).sort(byVolume);
  const leading = sorted.slice(0, 3);
  const others = sorted.slice(3).reduce((sum, group) => sum + group.value, 0);
  if (others) leading.push({ id: 'other-agents', label: 'Lainnya', value: others });
  if (unmapped) leading.push({ id: 'unmapped-agents', label: 'Agen belum terpetakan', value: unmapped });
  return leading;
}

export function overviewDistributions(
  companies: readonly Partner[], rows: readonly Application[], agents: readonly Partner[],
): OverviewDistributions {
  const stageCounts = countBy(rows, recruitmentStage);
  return {
    companyCountries: companyCountries(companies),
    companyIndustries: slices(countBy(companies, p => unrecorded(p.industry) || missingLabel)).sort(byVolume),
    recruitmentStages: stages.flatMap(label => {
      const value = stageCounts.get(label);
      return value ? [{ id: label, label, value }] : [];
    }),
    agentInterview: outcomes(rows, 'agentInterviewResult'),
    userInterview: outcomes(rows, 'userInterviewResult'),
    finalSelection: outcomes(rows, 'finalResult'),
    workBases: withFilter(slices(countBy(rows, workBase)).sort(byVolume), rows, 'workBase', workBase),
    agents: agentDistribution(rows, agents),
  };
}
