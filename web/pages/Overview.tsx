import { Link } from 'react-router-dom';
import { ArrowUpRight, CircleAlert } from 'lucide-react';
import type { Metric, OverviewResponse } from '../../shared/contracts';
import { apiPath, buildQuery, type ViewQuery } from '../lib/query';
import { number } from '../lib/format';
import { MetaLine } from '../components/ui';
import { OverviewCharts } from '../components/OverviewCharts';
const scopeLabels = { 'all-time': 'Seluruh master', 'apply-cohort': 'Cohort tanggal apply', reference: 'Tab referensi' };
export function metricHref(metric: Metric, filters: ViewQuery): string {
  if (metric.scope === 'all-time') return apiPath('/kandidat', { snapshotId: filters.snapshotId });
  if (metric.scope === 'reference') return apiPath('/keberangkatan', { snapshotId: filters.snapshotId });
  const query = buildQuery({ ...filters, ...metric.filter }); return `/rekrutmen${query ? `?${query}` : ''}`;
}
export function OverviewView({ data }: { data: OverviewResponse }) {
  const filters: ViewQuery = { ...data.meta.filters, snapshotId: data.meta.snapshotId };
  return <>
    <div className="overview-quality"><div><CircleAlert size={18} aria-hidden="true"/><span><strong>{number(data.quality.issueCount)} masalah data</strong> · {number(data.quality.criticalCount)} kritis · {number(data.quality.affectedApplications)} lamaran terdampak</span></div><Link to={apiPath('/kualitas-data', { snapshotId: data.meta.snapshotId })}>Tinjau kualitas data <ArrowUpRight size={15} aria-hidden="true"/></Link></div>
    <OverviewCharts data={data.distributions} filters={filters}/>
    <div className="metric-grid" data-testid="overview-metrics">{data.metrics.map(metric => <Link className={`metric-card ${metric.value === null ? 'metric-unavailable' : ''}`} key={metric.key} to={metricHref(metric, filters)} data-testid={`metric-${metric.key}`} aria-label={`${metric.label}: ${metric.value == null ? 'belum tersedia' : number(metric.value)} ${metric.unit}. ${metric.definition}`}><div className="metric-label">{metric.label}<ArrowUpRight size={16} aria-hidden="true"/></div><div className="metric-value">{number(metric.value)}<span>{metric.unit}</span></div><span className="metric-scope">{metric.value == null ? 'Belum tersedia · ' : ''}{scopeLabels[metric.scope]}</span><p>{metric.definition}</p></Link>)}</div>
    <MetaLine meta={data.meta}/>
  </>;
}
