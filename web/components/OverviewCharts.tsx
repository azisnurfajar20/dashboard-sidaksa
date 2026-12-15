import { Link } from 'react-router-dom';
import type { CompanyCountryChart, OverviewDistributions, OverviewOutcome, OverviewSlice } from '../../shared/contracts';
import { number } from '../lib/format';
import { apiPath, type ViewQuery } from '../lib/query';

const palette = ['#344e7a', '#e19a46', '#476f69', '#a86891', '#7473a1', '#a78343', '#4c7899'];
const mutedColor = '#a9b6c8';
const colors: Record<string, string> = {
  Aktif: '#344e7a', 'Non Aktif': '#d1a85f', 'Belum diisi': mutedColor,
  'Lolos': '#344e7a', 'Tidak Lolos': '#d1a85f', 'Pending': '#a69cc0',
  'Hired': '#367568', 'Lolos Seleksi Akhir': '#344e7a', 'Seleksi Akhir': '#6b7c9a',
  'Interview User': '#6862a1', 'Interview Agent': '#d1a85f', 'Terdaftar': '#8298b5',
  'Tahap belum tercatat': mutedColor, 'Land Base': '#d1a85f', 'Sea Base': '#344e7a',
  'other-agents': '#8274a6', 'unmapped-agents': mutedColor,
};
const percent = new Intl.NumberFormat('id-ID', { style: 'percent', maximumFractionDigits: 1 });
const companyScope = 'Seluruh Master Perusahaan';
const colorFor = (id: string, index: number) => Object.hasOwn(colors, id) ? colors[id]! : palette[index % palette.length]!;

function SliceLegend({ items, total, filters }: { items: OverviewSlice[]; total: number; filters: ViewQuery }) {
  return <ul className="overview-chart-legend" aria-label="Jumlah dan persentase">
    {items.map((item, index) => {
      const values = <>
        <span className="overview-chart-swatch" style={{ background: colorFor(item.id, index) }} aria-hidden="true"/>
        <span className="overview-chart-label">{item.label}</span>
        <span className="overview-chart-count">{number(item.value)}</span>
        <span className="overview-chart-share">{percent.format(item.value / total)}</span>
      </>;
      return <li key={item.id}>{item.filter
        ? <Link to={apiPath('/rekrutmen', { ...filters, ...item.filter })} className="overview-chart-legend-row">{values}</Link>
        : <span className="overview-chart-legend-row">{values}</span>}</li>;
    })}
  </ul>;
}

interface PieProps {
  title: string;
  id: string;
  items: OverviewSlice[];
  filters: ViewQuery;
  unit?: string;
  subtitle?: string;
  donut?: boolean;
  outcome?: OverviewOutcome;
}
function PieChart({ title, id, items, filters, unit = 'lamaran', subtitle, donut, outcome }: PieProps) {
  const total = outcome?.total ?? items.reduce((sum, item) => sum + item.value, 0);
  let offset = 0;
  const segments = items.map((item, index) => {
    const start = offset;
    offset += item.value;
    return { ...item, start: 100 * start / total, end: 100 * offset / total, color: colorFor(item.id, index) };
  });
  const gradient = segments.map(s => s.color + ' ' + s.start + '% ' + s.end + '%').join(', ');
  // Duplicate the single stop as needed by conic-gradient.
  const background = segments.length === 1 ? segments[0]!.color : 'conic-gradient(' + gradient + ')';
  const labelId = 'overview-chart-' + id;
  return <section className={'chart-panel overview-distribution' + (donut ? ' overview-distribution-donut' : '')} aria-labelledby={labelId} data-testid={labelId}>
    <div className="panel-heading"><div><h3 id={labelId}>{title}</h3>{subtitle && <p>{subtitle}</p>}</div></div>
    {total > 0 ? <div className="overview-pie-body">
      <div className="overview-pie" style={{ background }} aria-hidden="true">
        {donut && <span className="overview-pie-centre"><strong>{number(total)}</strong><span>{unit}</span></span>}
      </div>
      <SliceLegend items={items} total={total} filters={filters}/>
    </div> : <p className="chart-empty">{outcome?.missing ? 'Belum ada hasil tercatat.' : 'Tidak ada data untuk cakupan ini.'}</p>}
    {(total > 0 || !!outcome?.missing) && <footer className="overview-chart-footer">
      <span>{number(total)} {outcome ? 'hasil tercatat' : unit}</span>
      {!!outcome?.missing && (outcome.missingFilter
        ? <Link to={apiPath('/rekrutmen', { ...filters, ...outcome.missingFilter })}>{number(outcome.missing)} belum diisi</Link>
        : <span>{number(outcome.missing)} belum diisi</span>)}
    </footer>}
  </section>;
}

function CompanyCountries({ chart }: { chart: CompanyCountryChart }) {
  const width = Math.max(368, 50 + chart.rows.length * 39);
  const height = 244;
  const axisStart = 34;
  const baseline = 156;
  const plotHeight = 124;
  const peak = Math.max(1, ...chart.rows.map(row => row.total));
  const tickSize = Math.max(1, Math.ceil(peak / 4));
  const ticks = Array.from({ length: Math.ceil(peak / tickSize) + 1 }, (_, index) => index * tickSize);
  const ceiling = ticks.at(-1)!;
  const step = (width - axisStart - 12) / Math.max(chart.rows.length, 1);
  const barWidth = Math.min(28, step * 0.67);
  return <section className="chart-panel overview-distribution" aria-labelledby="overview-chart-company-countries" data-testid="overview-chart-company-countries">
    <div className="panel-heading"><div><h3 id="overview-chart-company-countries">Perusahaan per Negara</h3><p>{companyScope}</p></div></div>
    {chart.total === 0 ? <p className="chart-empty">Tidak ada data perusahaan.</p> : <>
      <ul className="overview-stack-legend" aria-label="Status kerja sama">
        {chart.statuses.map((status, index) => <li key={status}><span className="overview-chart-swatch" style={{ background: colorFor(status, index) }} aria-hidden="true"/>{status}</li>)}
      </ul>
      <div className="overview-stack-scroll" role="region" aria-label="Grafik batang menurut negara, dapat digulir" tabIndex={0}>
        <svg viewBox={'0 0 ' + width + ' ' + height} width={width} height={height} aria-hidden="true">
          {ticks.map(tick => {
            const y = baseline - tick / ceiling * plotHeight;
            return <g key={tick}><line className="overview-grid-line" x1={axisStart} y1={y} x2={width - 8} y2={y}/><text x={axisStart - 5} y={y + 4} textAnchor="end">{number(tick)}</text></g>;
          })}
          {chart.rows.map((row, index) => {
            const x = axisStart + (index + 0.5) * step;
            let running = 0;
            return <g key={row.country}>
              <title>{row.country + ' · ' + chart.statuses.map((status, i) => status + ' ' + number(row.values[i])).join(', ')}</title>
              {row.values.map((value, i) => {
                running += value;
                return value > 0 && <rect key={chart.statuses[i]} x={x - barWidth / 2} y={baseline - running / ceiling * plotHeight} width={barWidth} height={value / ceiling * plotHeight} fill={colorFor(chart.statuses[i]!, i)}/>;
              })}
              <text className="overview-stack-total" x={x} y={baseline - row.total / ceiling * plotHeight - 5} textAnchor="middle">{number(row.total)}</text>
              <text x={x} y={baseline + 15} transform={'rotate(-58 ' + x + ' ' + (baseline + 15) + ')'} textAnchor="end">{row.country.length > 17 ? row.country.slice(0, 16) + '…' : row.country}</text>
            </g>;
          })}
        </svg>
      </div>
      <footer className="overview-chart-footer"><span>{number(chart.total)} baris perusahaan</span></footer>
      <details className="overview-country-details">
        <summary>Jumlah per negara dan status</summary>
        <div className="overview-stack-scroll" role="region" aria-label="Tabel jumlah per negara" tabIndex={0}>
          <table className="overview-country-table">
            <thead><tr><th scope="col">Negara</th>{chart.statuses.map(status => <th key={status} scope="col">{status}</th>)}<th scope="col">Total</th></tr></thead>
            <tbody>{chart.rows.map(row => <tr key={row.country}><th scope="row">{row.country}</th>{row.values.map((value, i) => <td key={chart.statuses[i]}>{number(value)}</td>)}<td>{number(row.total)}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </>}
  </section>;
}

export function OverviewCharts({ data, filters }: { data: OverviewDistributions; filters: ViewQuery }) {
  return <div className="overview-distributions">
    <section className="overview-chart-section" aria-labelledby="overview-company-heading">
      <h2 id="overview-company-heading">Mitra dan Perusahaan</h2>
      <div className="charts-grid">
        <CompanyCountries chart={data.companyCountries}/>
        <PieChart id="company-types" title="Jenis Perusahaan" subtitle={companyScope} items={data.companyIndustries} filters={filters} unit="baris perusahaan"/>
      </div>
    </section>
    <section className="overview-chart-section" aria-labelledby="overview-recruitment-heading">
      <h2 id="overview-recruitment-heading">Proses Rekrutmen Kerja Alumni</h2>
      <div className="overview-recruitment-grid">
        <PieChart id="recruitment-stage" title="Tahap Rekrutmen" subtitle="Satu tahap terakhir tercatat per lamaran." items={data.recruitmentStages} filters={filters} donut/>
        <PieChart id="agent-interview" title="Interview Agent" items={data.agentInterview.slices} outcome={data.agentInterview} filters={filters}/>
        <PieChart id="user-interview" title="Interview User" items={data.userInterview.slices} outcome={data.userInterview} filters={filters}/>
        <PieChart id="final-selection" title="Seleksi Akhir" subtitle="Lolos menunjukkan hasil seleksi." items={data.finalSelection.slices} outcome={data.finalSelection} filters={filters}/>
      </div>
    </section>
    <section className="overview-chart-section" aria-labelledby="overview-work-heading">
      <h2 id="overview-work-heading">Basis Kerja dan Agen</h2>
      <div className="charts-grid">
        <PieChart id="work-bases" title="Basis Kerja" items={data.workBases} filters={filters}/>
        <PieChart id="applications-by-agent" title="Lamaran per Agen" subtitle="Tiga agen dengan volume lamaran tertinggi." items={data.agents} filters={filters}/>
      </div>
    </section>
  </div>;
}
