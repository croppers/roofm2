'use client';

import { useEffect, useRef, useState } from 'react';
import { Bar } from 'react-chartjs-2';
import {
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LinearScale,
  Title,
  Tooltip,
} from 'chart.js';
import type { ChartOptions } from 'chart.js';
import type { EstimateAssumptions } from '../utils/estimates';
import {
  MONTHS,
  RESIDENTIAL_SOLAR_REFERENCE_KW,
  isAboveResidentialSolarReference,
} from '../utils/estimates';

ChartJS.register(CategoryScale, LinearScale, BarElement, Title, Tooltip, Legend);

export interface PotentialResults {
  monthlySolarKwh: number[];
  annualSolarKwh: number;
  capacityKw: number;
  capacityFactorPercent?: number;
  solarMethod: 'pysam-pvwatts-v8' | 'screening';
  solarSource?: {
    model: string;
    version: string;
    weather: string;
    period: string;
    timeStandard: string;
    years: number[];
  };
  solarWarning?: string;
  monthlyRainwaterLiters: number[];
  annualRainwaterLiters: number;
  climateSource: {
    name: string;
    period: string;
  };
}

interface ReportDownloadProps {
  address: string;
  areaSqm: number;
  location: { lat: number; lng: number };
  assumptions: EstimateAssumptions;
  results: PotentialResults;
}

const number = (value: number, maximumFractionDigits = 0) =>
  value.toLocaleString(undefined, { maximumFractionDigits });

const yearList = (years: number[]) => {
  if (years.length <= 1) return years.join('');
  if (years.length === 2) return `${years[0]} and ${years[1]}`;
  return `${years.slice(0, -1).join(', ')}, and ${years[years.length - 1]}`;
};

const chartOptions = (title: string, unit: string, isDark: boolean): ChartOptions<'bar'> => {
  const textColor = isDark ? '#d1d5db' : '#4b5563';
  const tickColor = isDark ? '#9ca3af' : '#6b7280';

  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: {
      legend: { display: false },
      title: {
        display: true,
        text: title,
        color: textColor,
        font: { size: 14, weight: 'bold' },
      },
      tooltip: {
        callbacks: {
          label: context => `${number(Number(context.raw), 0)} ${unit}`,
        },
      },
    },
    scales: {
      x: {
        grid: { display: false },
        ticks: { color: tickColor },
      },
      y: {
        beginAtZero: true,
        grid: { color: isDark ? 'rgba(156, 163, 175, 0.18)' : 'rgba(107, 114, 128, 0.15)' },
        ticks: {
          color: tickColor,
          callback: value => number(Number(value), 0),
        },
        title: {
          display: true,
          text: unit,
          color: tickColor,
        },
      },
    },
  };
};

export default function ReportDownload({
  address,
  areaSqm,
  location,
  assumptions,
  results,
}: ReportDownloadProps) {
  const [isGenerating, setIsGenerating] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [isDark, setIsDark] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => setIsDark(root.classList.contains('dark'));
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const sqft = areaSqm * 10.7639104167;
  const rainGallons = results.annualRainwaterLiters * 0.264172052;
  const specificSolarYield =
    results.capacityKw > 0 ? results.annualSolarKwh / results.capacityKw : 0;
  const isAboveResidentialReference =
    isAboveResidentialSolarReference(results.capacityKw);
  const solarMethodLabel =
    results.solarMethod === 'pysam-pvwatts-v8'
      ? 'PySAM PVWatts V8 with hourly NASA POWER weather'
      : 'NASA POWER monthly screening model';
  const solarProvenance = results.solarSource
    ? `Mean of hourly ${results.solarSource.model} ${results.solarSource.version} `
      + `simulations for ${yearList(results.solarSource.years)} using `
      + `${results.solarSource.weather} (${results.solarSource.timeStandard})`
    : `${solarMethodLabel}, ${results.climateSource.period}`;

  const solarData = {
    labels: [...MONTHS],
    datasets: [
      {
        data: results.monthlySolarKwh,
        backgroundColor: '#2563eb',
        borderRadius: 3,
      },
    ],
  };

  const waterData = {
    labels: [...MONTHS],
    datasets: [
      {
        data: results.monthlyRainwaterLiters,
        backgroundColor: '#059669',
        borderRadius: 3,
      },
    ],
  };

  const downloadPDF = async () => {
    setIsGenerating(true);
    setPdfError(null);

    try {
      const { jsPDF } = await import('jspdf');
      const doc = new jsPDF({ unit: 'mm', format: 'letter' });
      const pageWidth = doc.internal.pageSize.getWidth();
      const pageHeight = doc.internal.pageSize.getHeight();
      const margin = 16;
      const contentWidth = pageWidth - margin * 2;
      let y = 18;

      const ensureSpace = (height: number) => {
        if (y + height > pageHeight - margin) {
          doc.addPage();
          y = margin;
        }
      };

      const writeWrapped = (text: string, size = 10, gap = 5) => {
        doc.setFontSize(size);
        const lines = doc.splitTextToSize(text, contentWidth);
        ensureSpace(lines.length * gap + 2);
        doc.text(lines, margin, y);
        y += lines.length * gap + 2;
      };

      doc.setProperties({
        title: `Roofm2 planning estimate - ${address}`,
        subject: 'Solar generation and rainwater collection screening estimate',
        author: 'Roofm2',
      });

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(20);
      doc.text('Roofm2 planning estimate', margin, y);
      y += 9;
      doc.setFont('helvetica', 'normal');
      writeWrapped(address, 11);
      writeWrapped(
        `Generated ${new Date().toLocaleDateString()} | ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}`,
        8
      );

      doc.setDrawColor(210);
      doc.line(margin, y, pageWidth - margin, y);
      y += 8;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.text('Annual summary', margin, y);
      y += 7;
      doc.setFont('helvetica', 'normal');
      writeWrapped(`Horizontal roof area: ${number(areaSqm, 1)} m2 (${number(sqft, 0)} ft2)`);
      writeWrapped(`Modeled solar array: ${number(results.capacityKw, 1)} kW DC`);
      writeWrapped(`Estimated solar generation: ${number(results.annualSolarKwh)} kWh/year`);
      writeWrapped(
        `Modeled solar specific yield: ${number(specificSolarYield)} kWh per installed kW-year`
      );
      if (results.capacityFactorPercent !== undefined) {
        writeWrapped(`Modeled AC capacity factor: ${number(results.capacityFactorPercent, 1)}%`);
      }
      writeWrapped(
        `Annual rain capture potential: ${number(results.annualRainwaterLiters)} L/year (${number(rainGallons)} gal/year)`
      );

      y += 2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.text('Assumptions', margin, y);
      y += 7;
      doc.setFont('helvetica', 'normal');
      writeWrapped(
        `Roof tilt ${assumptions.tiltDeg} deg | azimuth ${assumptions.azimuthDeg} deg | effective whole-roof panel coverage ${number(assumptions.panelCoverage * 100)}% | module efficiency ${number(assumptions.moduleEfficiency * 100)}% | system losses ${assumptions.lossesPercent}% | roof runoff collection efficiency ${number(assumptions.runoffEfficiency * 100)}%`
      );
      if (isAboveResidentialReference) {
        writeWrapped(
          `Residential size context: this roof-potential estimate is above a common ${RESIDENTIAL_SOLAR_REFERENCE_KW.min}-${RESIDENTIAL_SOLAR_REFERENCE_KW.max} kW residential reference range. It is not a recommended system size or a match to electricity use.`,
          9
        );
      }

      y += 2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.text('Monthly estimates', margin, y);
      y += 7;

      const widths = [30, 55, 62];
      const rowHeight = 7;
      const drawRow = (cells: string[], header = false) => {
        ensureSpace(rowHeight);
        if (header) {
          doc.setFillColor(238, 242, 255);
          doc.rect(margin, y - 5, widths.reduce((sum, width) => sum + width, 0), rowHeight, 'F');
          doc.setFont('helvetica', 'bold');
        } else {
          doc.setFont('helvetica', 'normal');
        }
        doc.setFontSize(9);
        let x = margin + 2;
        cells.forEach((cell, index) => {
          doc.text(cell, x, y);
          x += widths[index];
        });
        y += rowHeight;
      };

      drawRow(['Month', 'Solar (kWh)', 'Rainwater (L)'], true);
      MONTHS.forEach((month, index) => {
        drawRow([
          month,
          number(results.monthlySolarKwh[index]),
          number(results.monthlyRainwaterLiters[index]),
        ]);
      });

      y += 4;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.text('Method and limitations', margin, y);
      y += 7;
      doc.setFont('helvetica', 'normal');
      writeWrapped(
        `Solar method: ${solarProvenance}. Total solar generation scales with the assumed effective panel coverage, and all panels receive one modeled tilt and azimuth. The roof outline does not detect individual facets, shade, obstructions, setbacks, structural suitability, electricity use, or economics.`
      );
      writeWrapped(
        `Rainwater climate: ${results.climateSource.name}, ${results.climateSource.period}. Rainwater is roof runoff potential after the selected collection efficiency, not usable water supply. It excludes tank capacity, overflow, first-flush diversion, demand timing, treatment, and local water-quality requirements; seasonal climates may require substantial storage.`
      );
      if (results.solarWarning) {
        writeWrapped(`Fallback solar estimate: ${results.solarWarning}`, 9);
      }
      writeWrapped(
        'This is an early planning estimate, not an engineering design, structural assessment, utility quote, or guarantee. Verify the suggested outline, roof condition, shading, equipment layout, permits, and local requirements with qualified professionals.',
        9
      );

      const safeName = address
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60)
        .toLowerCase();
      doc.save(`roofm2-${safeName || 'estimate'}.pdf`);
    } catch {
      setPdfError('The PDF could not be generated. Please try again.');
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <section
      className="space-y-5"
      aria-labelledby="results-heading"
      data-testid="estimate-results"
    >
      <div>
        <p className="text-sm font-medium text-primary-700 dark:text-primary-300">
          {results.solarMethod === 'screening' ? 'Fallback planning estimate' : 'Planning estimate'}
        </p>
        <h2
          id="results-heading"
          ref={headingRef}
          tabIndex={-1}
          className="text-2xl font-semibold tracking-tight text-gray-900 outline-none dark:text-white"
        >
          Screening potential at this roof
        </h2>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{address}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card p-5">
          <p className="text-sm text-gray-600 dark:text-gray-300">Modeled solar array</p>
          <p className="mt-1 text-2xl font-semibold text-gray-900 dark:text-white">
            {number(results.capacityKw, 1)} kW
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            DC nameplate under current layout assumptions
          </p>
        </div>
        <div className="card p-5">
          <p className="text-sm text-gray-600 dark:text-gray-300">Solar generation</p>
          <p className="mt-1 text-2xl font-semibold text-gray-900 dark:text-white">
            {number(results.annualSolarKwh)} kWh
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {number(specificSolarYield)} kWh per installed kW-year
          </p>
        </div>
        <div className="card p-5">
          <p className="text-sm text-gray-600 dark:text-gray-300">
            Annual rain capture potential
          </p>
          <p className="mt-1 text-2xl font-semibold text-gray-900 dark:text-white">
            {number(results.annualRainwaterLiters)} L
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {number(rainGallons)} gal/year
          </p>
          <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-gray-400">
            Before tank capacity, overflow, and demand timing
          </p>
        </div>
      </div>

      <div className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">
        <p>
          Solar: <strong>{solarProvenance}</strong>. Rainwater climate:{' '}
          {results.climateSource.name}, {results.climateSource.period}.
        </p>
        <p className="mt-2">
          <strong>How to read solar:</strong> the weather-based specific yield describes production
          per installed kW. Total capacity and generation depend on the assumed effective
          whole-roof coverage, with one tilt and azimuth applied to every panel.
        </p>
        <p className="mt-2">
          <strong>How to read rainwater:</strong> this is roof runoff potential after the selected
          collection efficiency, not usable supply. Capturing the annual total depends on tank
          size and rainfall timing; strongly seasonal climates may require substantial storage.
        </p>
        {results.solarWarning && (
          <p role="status" className="mt-2 text-amber-700 dark:text-amber-300">
            <strong>Fallback solar estimate:</strong> {results.solarWarning}
          </p>
        )}
      </div>

      {isAboveResidentialReference && (
        <div
          role="note"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <strong>Residential size context:</strong> this modeled roof potential is above a common{' '}
          {RESIDENTIAL_SOLAR_REFERENCE_KW.min}–{RESIDENTIAL_SOLAR_REFERENCE_KW.max} kW residential
          reference range. It can be valid for a large home or commercial roof, but it is not a
          recommended system size or a match to electricity use.
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card p-4">
          <div className="h-72">
            <Bar options={chartOptions('Monthly solar generation', 'kWh', isDark)} data={solarData} />
          </div>
        </div>
        <div className="card p-4">
          <div className="h-72">
            <Bar
              options={chartOptions('Monthly rain capture potential', 'liters', isDark)}
              data={waterData}
            />
          </div>
        </div>
      </div>

      <details className="card group">
        <summary className="cursor-pointer px-5 py-4 font-medium text-gray-800 dark:text-gray-100">
          Accessible monthly data
        </summary>
        <div className="overflow-x-auto border-t border-gray-100 dark:border-gray-700">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 text-gray-600 dark:bg-gray-900/40 dark:text-gray-300">
              <tr>
                <th className="px-5 py-3 font-medium">Month</th>
                <th className="px-5 py-3 font-medium">Solar (kWh)</th>
                <th className="px-5 py-3 font-medium">Rainwater (L)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
              {MONTHS.map((month, index) => (
                <tr key={month}>
                  <th className="px-5 py-3 font-medium text-gray-800 dark:text-gray-100">{month}</th>
                  <td className="px-5 py-3">{number(results.monthlySolarKwh[index])}</td>
                  <td className="px-5 py-3">{number(results.monthlyRainwaterLiters[index])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <div className="flex flex-col items-start justify-between gap-3 rounded-lg border border-gray-200 bg-gray-50 p-4 sm:flex-row sm:items-center dark:border-gray-700 dark:bg-gray-800/60">
        <p className="max-w-2xl text-xs leading-5 text-gray-600 dark:text-gray-300">
          Planning estimate only. Verify roof geometry, shading, structural capacity, equipment layout,
          local permits, and water-quality requirements before making a decision.
        </p>
        <button
          type="button"
          onClick={downloadPDF}
          disabled={isGenerating}
          className="btn-primary shrink-0 disabled:cursor-wait disabled:opacity-60"
        >
          {isGenerating ? 'Creating PDF…' : 'Download PDF'}
        </button>
      </div>
      {pdfError && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {pdfError}
        </p>
      )}
    </section>
  );
}
