import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { fetchDatasets } from '@/api/datasets';
import type { MadeFrom } from '@/types';
import { formatNumber } from '@/lib/formatNumber';
import { formatFps } from '@/lib/streamQuality';

interface Props {
  madeFrom: MadeFrom;
  orgSlug: string;
  workspaceId: string;
}

const span = (first: number, count: number) =>
  count === 1 ? formatNumber(first) : `${formatNumber(first)}–${formatNumber(first + count - 1)}`;

/** Where each clip of a video made of clips comes from: its video and frames there, and
 *  its frames in this video. */
export default function MadeFromClips({ madeFrom, orgSlug, workspaceId }: Props) {
  const parts = madeFrom.parts;
  // The workspace's datasets, as the sidebar lists them: a video deleted since has no link.
  const { data: present } = useQuery({
    queryKey: ['datasets', workspaceId],
    queryFn: () => fetchDatasets(workspaceId),
    select: (datasets) => new Set(datasets.map((d) => d.id)),
  });
  const videos = new Set(parts.map((p) => p.dataset_id)).size;
  // Joins made before the samples were recorded have none to show.
  const withSamples = parts.some((p) => p.samples?.length);
  return (
    <div className="page-section px-5 py-3 space-y-2">
      <p
        className="text-sm text-slate-700"
        title={`${formatFps(madeFrom.fps)} fps, ${madeFrom.width}×${madeFrom.height}`}
      >
        Made from {parts.length === 1 ? '1 clip' : `${formatNumber(parts.length)} clips`} of{' '}
        {videos === 1 ? '1 video' : `${formatNumber(videos)} videos`}, event{' '}
        <span className="font-medium">{madeFrom.event}</span>
      </p>
      <div className="max-h-56 overflow-y-auto rounded border border-slate-200">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-slate-50 text-left text-slate-500">
            <tr>
              <th className="px-3 py-1.5 font-medium">Video</th>
              {withSamples && <th className="px-3 py-1.5 font-medium">Sample</th>}
              <th className="px-3 py-1.5 font-medium">Frames there</th>
              <th className="px-3 py-1.5 font-medium">Frames here</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 tabular-nums">
            {parts.map((p) => (
              <tr key={p.at}>
                <td className="px-3 py-1 truncate max-w-[16rem]">
                  {present && !present.has(p.dataset_id) ? (
                    <span className="text-slate-400" title="Deleted">
                      {p.dataset_name}
                    </span>
                  ) : (
                    <Link
                      className="text-brand-600 hover:text-brand-800 font-medium"
                      to={`/org/${orgSlug}/ws/${workspaceId}/ds/${p.dataset_id}`}
                    >
                      {p.dataset_name}
                    </Link>
                  )}
                </td>
                {withSamples && (
                  <td className="px-3 py-1 truncate max-w-[12rem]">
                    {(p.samples ?? []).map((x) => x.name).join(', ')}
                  </td>
                )}
                <td className="px-3 py-1">
                  {span(p.first, p.last - p.first + 1)}
                  {p.step && p.step > 1 ? `, 1 in ${formatNumber(p.step)}` : ''}
                </td>
                <td className="px-3 py-1">{span(p.at, p.frames)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
