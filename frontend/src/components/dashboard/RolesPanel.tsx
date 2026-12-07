import { Check, Minus } from 'lucide-react';
import { orgRoleBadge, type OrgRole } from '@/lib/roles';

/* What each role may do, as the server enforces it (backend/src/routes,
 * backend/src/services/access.py, Documentation/04-auth-and-authorization.md).
 * This table only describes the permissions, so a change on the server must be
 * made here too. */

/** true: allowed. false: not allowed. A string: allowed, with that limit. */
type Cell = boolean | string;

interface Row {
  action: string;
  cells: Cell[];
}

interface Section {
  title: string;
  rows: Row[];
}

const ORG_ROLES: OrgRole[] = ['owner', 'admin', 'manager', 'annotator'];

const ORG_SECTIONS: Section[] = [
  {
    title: 'Organization',
    rows: [
      {
        action: "See the organization's workspaces, datasets and statistics",
        cells: [true, true, true, true],
      },
      { action: "See members' email addresses", cells: [true, true, true, false] },
      {
        action: 'Add members',
        cells: ['Any role but owner', 'As manager or annotator', 'As annotator', false],
      },
      {
        action: "Change a member's role, or remove them",
        cells: ['Anyone but themselves', 'Managers and annotators', false, false],
      },
      { action: 'Rename the organization', cells: [true, true, false, false] },
      { action: 'Transfer ownership', cells: [true, false, false, false] },
      { action: 'Delete the organization', cells: [true, false, false, false] },
      { action: 'Download the statistics (ZIP)', cells: [true, true, true, false] },
    ],
  },
  {
    title: 'Workspaces and datasets',
    rows: [
      {
        action: 'Create and edit workspaces, including how final sets are built',
        cells: [true, true, true, false],
      },
      { action: 'Delete a workspace', cells: [true, true, false, false] },
      {
        action: 'Create, edit and delete datasets; upload, reset and reprocess videos and scans',
        cells: [true, true, true, false],
      },
      { action: 'Create, edit, reorder and delete labels', cells: [true, true, true, false] },
      {
        action: 'Create and delete samples; assign annotators and reviewers',
        cells: [true, true, true, false],
      },
      {
        action: 'See the samples of a dataset',
        cells: [true, true, true, 'Only those assigned to them'],
      },
      { action: 'Download a dataset export', cells: [true, true, true, false] },
      { action: 'Fine-tune and manage AI models', cells: [true, true, true, false] },
      { action: 'Use the AI tools while annotating', cells: [true, true, true, true] },
    ],
  },
];

// In the same order as the organization roles: most rights on the left.
const SAMPLE_ROLES = [
  'Owner, admin or manager',
  'Reviewer of the sample',
  'Annotator of the sample',
];

const SAMPLE_SECTIONS: Section[] = [
  {
    title: 'In the editor',
    rows: [
      { action: 'Open the sample', cells: [true, true, true] },
      {
        action: 'Draw and edit their own annotations',
        cells: [true, true, 'Until it goes to review'],
      },
      { action: "See the other annotators' annotations", cells: [true, true, false] },
      { action: 'See inter-rater agreement', cells: [true, true, false] },
      { action: 'Build and adjust the final set', cells: [true, true, false] },
      { action: 'Raise issues and comment on them', cells: [true, true, true] },
    ],
  },
  {
    title: 'Status and files',
    rows: [
      { action: 'Start the sample and mark it complete', cells: [true, false, true] },
      { action: 'Send it to review, approve it, or send it back', cells: [true, true, false] },
      { action: "Download the sample's COCO file", cells: [true, true, false] },
      { action: "See everyone's time on the sample", cells: [true, true, false] },
    ],
  },
];

function CellView({ cell }: { cell: Cell }) {
  if (cell === false) {
    return (
      <span role="img" aria-label="No" className="inline-flex">
        <Minus size={14} className="text-slate-300" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="inline-flex flex-col items-center gap-0.5">
      <span role="img" aria-label="Yes" className="inline-flex">
        <Check size={14} className="text-emerald-600" aria-hidden="true" />
      </span>
      {typeof cell === 'string' && (
        <span className="text-[0.6875rem] leading-tight text-slate-500">{cell}</span>
      )}
    </span>
  );
}

function RolesTable({
  caption,
  columns,
  sections,
  highlight,
}: {
  caption: string;
  columns: string[];
  sections: Section[];
  highlight?: number;
}) {
  const headCls = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-900';
  const colCls = (i: number) => (i === highlight ? 'bg-brand-50/60' : '');
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-slate-200">
            <th scope="col" className={`${headCls} pl-5 text-left`}>
              Action
            </th>
            {columns.map((c, i) => (
              <th scope="col" key={c} className={`${headCls} w-32 text-center ${colCls(i)}`}>
                {c}
                {i === highlight && (
                  <span className="ml-1 badge-brand py-0 text-[0.5625rem] normal-case tracking-normal">
                    You
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        {sections.map((s) => (
          <tbody key={s.title} className="divide-y divide-slate-200">
            <tr>
              <th
                scope="rowgroup"
                colSpan={columns.length + 1}
                className="band px-5 py-1.5 text-left text-[0.6875rem] font-semibold uppercase tracking-wider text-slate-500"
              >
                {s.title}
              </th>
            </tr>
            {s.rows.map((r) => (
              <tr key={r.action}>
                <th scope="row" className="px-5 py-2 text-left font-normal text-slate-700">
                  {r.action}
                </th>
                {r.cells.map((cell, i) => (
                  <td key={columns[i]} className={`px-3 py-2 text-center ${colCls(i)}`}>
                    <CellView cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

/** The Roles tab of the organization settings: who may do what. */
export default function RolesPanel({ myRole }: { myRole?: OrgRole }) {
  const mine = myRole ? ORG_ROLES.indexOf(myRole) : -1;
  return (
    <>
      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3
            className="section-heading"
            title="Each member has one of these roles in the organization, set in Members."
          >
            Organization roles
          </h3>
        </div>
        <RolesTable
          caption="What each organization role can do"
          columns={ORG_ROLES.map((r) => orgRoleBadge(r).label)}
          sections={ORG_SECTIONS}
          highlight={mine >= 0 ? mine : undefined}
        />
      </div>

      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3
            className="section-heading"
            title="A manager assigns people to each sample as its annotators and reviewers. Any member can be given either role, whatever their role in the organization."
          >
            Roles on a sample
          </h3>
        </div>
        <RolesTable
          caption="What each role on a sample can do"
          columns={SAMPLE_ROLES}
          sections={SAMPLE_SECTIONS}
        />
        <div className="space-y-1.5 border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
          <p>
            Annotators work blind. On a sample they annotate, they only see their own annotations.
          </p>
          <p>
            This also applies to owners, admins and managers assigned as a sample's annotator. They
            don't see the other annotations, the agreement or the final set on that sample. Dataset
            exports and statistics still include it.
          </p>
          <p>
            No one can edit someone else's annotations. The reviewer builds the final set from the
            annotators' work. The annotators' own annotations stay unchanged and are used for the
            agreement scores.
          </p>
        </div>
      </div>
    </>
  );
}
