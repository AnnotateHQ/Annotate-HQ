import { useEffect, useId, useState } from 'react';
import { ChevronLeft, ChevronRight, ChevronUp, ChevronDown } from 'lucide-react';
import { useEditorUIStore, useViewportStore } from '../../stores/editor';
import VideoPropagationPanel from './VideoPropagationPanel';
import DeleteRangePanel from './DeleteRangePanel';
import ObjectSidebar from './ObjectSidebar';
import LabelsSidebar from './LabelsSidebar';
import ReviewPanel from './ReviewPanel';
import AgreementPanel from './AgreementPanel';
import FinalSetPanel from './FinalSetPanel';
import {
  buttonKeysBack,
  checkboxKeysBack,
  sliderKeysBack,
} from '../../hooks/editor/keysBackAfterPick';
import type { FinalSet } from '../../api/finalSet';
import type { Dataset, Sample } from '@/types';

/** The open tab and the others; the dark: half is for CT scans. */
const TAB_ON =
  'text-slate-600 border-b-2 border-slate-600 bg-white dark:text-gray-100 dark:border-gray-300 dark:bg-gray-800';
const TAB_OFF =
  'text-gray-600 hover:text-gray-800 hover:bg-gray-50 dark:text-gray-400 dark:hover:text-gray-100 dark:hover:bg-gray-700';

interface Props {
  dataset: Dataset;
  sample: Sample;
  openIssueCount: number;
  /** Inter-rater agreement is a reviewer's QA metric: shown to the sample's
   *  reviewer (and managers), never to someone annotating this sample, even
   *  a manager, so it cannot steer their work. */
  canSeeAgreement: boolean;
  /** Final-set controls for the sample's reviewer (not its annotators):
   *  whether the reviewer may change its rule, and the function that runs a
   *  change. Null for a user who does not review the sample; undefined while
   *  that is not known yet. */
  finalSet?: {
    canManage: boolean;
    onAction: (run: () => Promise<FinalSet>) => Promise<boolean>;
  } | null;
  /** Out of view entirely (the full-width fine-tune view). */
  hidden?: boolean;
  /** Saves the user's unsaved work, because a Propagate run on the server
   *  reads it from there. Resolves to whether the save worked. */
  save?: () => Promise<boolean>;
}

/** Right sidebar: objects/labels/issues tabs + appearance controls, collapsible.
 *
 *  When closed or hidden, it stays mounted and is only moved out of view,
 *  because the propagation panel inside owns a running propagation, and
 *  unmounting the panel would end the run. */
export default function EditorSidebar({
  dataset,
  sample,
  openIssueCount,
  canSeeAgreement,
  finalSet,
  hidden = false,
  save,
}: Props) {
  const sidebarCollapsed = useEditorUIStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useEditorUIStore((s) => s.setSidebarCollapsed);
  const sidebarTab = useEditorUIStore((s) => s.sidebarTab);
  const setSidebarTab = useEditorUIStore((s) => s.setSidebarTab);

  const brightness = useViewportStore((s) => s.brightness);
  const setBrightness = useViewportStore((s) => s.setBrightness);
  const contrast = useViewportStore((s) => s.contrast);
  const setContrast = useViewportStore((s) => s.setContrast);
  const labelOpacity = useViewportStore((s) => s.labelOpacity);
  const setLabelOpacity = useViewportStore((s) => s.setLabelOpacity);
  const showLabelNames = useViewportStore((s) => s.showLabelNames);
  const setShowLabelNames = useViewportStore((s) => s.setShowLabelNames);
  const colorBy = useViewportStore((s) => s.colorBy);
  const setColorBy = useViewportStore((s) => s.setColorBy);

  // The Final tab exists only for the sample's reviewer. If it is still open
  // from another sample, fall back to Objects rather than an empty panel, once
  // it is known that the user does not review this one (not while their roles
  // are still loading).
  useEffect(() => {
    if (finalSet === null && sidebarTab === 'final') setSidebarTab('objects');
  }, [finalSet, sidebarTab, setSidebarTab]);

  // Closed by default: brightness, contrast and opacity are usually set once
  // per video and then left alone, so an open panel would mostly take room
  // from the labels above it.
  const [appearanceCollapsed, setAppearanceCollapsed] = useState(true);
  const id = useId();

  // Colouring by annotator is for users who see every layer. Someone
  // annotating the sample sees only their own layer, so the option is not
  // offered; if it is still on from another sample, it switches back to
  // colouring by label.
  const colorModes = canSeeAgreement
    ? (['label', 'instance', 'group', 'annotator'] as const)
    : (['label', 'instance', 'group'] as const);
  // Only once the user's roles are known: finalSet is undefined until then.
  const rolesKnown = finalSet !== undefined;
  useEffect(() => {
    if (rolesKnown && !canSeeAgreement && colorBy === 'annotator') setColorBy('label');
  }, [rolesKnown, canSeeAgreement, colorBy, setColorBy]);

  return (
    <>
      {sidebarCollapsed && !hidden && (
        <button
          onClick={() => setSidebarCollapsed(false)}
          className="fixed right-0 bottom-20 z-50 bg-white hover:bg-gray-100 border border-gray-300 border-r-0 rounded-l-lg px-1.5 py-3 shadow-md text-gray-600 hover:text-gray-800 transition-colors dark:bg-gray-800 dark:hover:bg-gray-700 dark:border-slate-600 dark:text-gray-300 dark:hover:text-gray-100"
          title="Expand sidebar (])"
          aria-label="Expand sidebar (])"
        >
          <ChevronLeft size={14} />
        </button>
      )}

      {/* ═══ RIGHT SIDEBAR (300px, collapsible) ═══ */}
      <aside
        className={`bg-[#fafafa] border-l border-[#f0f0f0] flex-col shrink-0 transition-all duration-200 relative dark:bg-gray-800 dark:border-slate-500 dark:text-gray-200 ${
          sidebarCollapsed ? 'w-0 overflow-hidden' : 'w-[18.75rem]'
        } ${hidden ? 'hidden' : 'flex'}`}
      >
        {/* Collapse toggle */}
        {!sidebarCollapsed && (
          <button
            onClick={() => setSidebarCollapsed(true)}
            className="absolute -left-3 bottom-20 z-40 bg-white hover:bg-gray-100 border border-gray-300 rounded-full w-6 h-6 flex items-center justify-center shadow-sm text-gray-500 hover:text-gray-700 transition-colors dark:bg-gray-800 dark:hover:bg-gray-700 dark:border-slate-600 dark:text-gray-300 dark:hover:text-gray-100"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
          >
            <ChevronRight size={12} />
          </button>
        )}

        <div className={sidebarCollapsed ? 'hidden' : 'contents'}>
          {/* Tabs */}
          <div className="flex border-b border-[#f0f0f0] dark:border-slate-700 dark:bg-gray-900">
            {/* The reviewer's tab, first and in the final set's purple. */}
            {finalSet && (
              <button
                {...buttonKeysBack}
                onClick={() => setSidebarTab('final')}
                className={`flex-1 px-3 py-2 text-sm font-semibold transition-colors ${
                  sidebarTab === 'final'
                    ? 'text-purple-700 border-b-2 border-purple-600 bg-purple-50 dark:text-purple-200 dark:border-purple-400 dark:bg-purple-950'
                    : 'text-purple-700 bg-purple-50/60 hover:bg-purple-100 dark:text-purple-300 dark:bg-purple-950/50 dark:hover:bg-purple-900/60'
                }`}
                title="The final set: the annotators' work combined by the rule"
              >
                Final
              </button>
            )}
            <button
              {...buttonKeysBack}
              onClick={() => setSidebarTab('objects')}
              className={`flex-1 px-3 py-2 text-sm font-medium transition-colors ${
                sidebarTab === 'objects' ? TAB_ON : TAB_OFF
              }`}
            >
              Objects
            </button>
            <button
              {...buttonKeysBack}
              onClick={() => setSidebarTab('labels')}
              className={`flex-1 px-3 py-2 text-sm font-medium transition-colors relative ${
                sidebarTab === 'labels' ? TAB_ON : TAB_OFF
              }`}
            >
              Labels
            </button>
            <button
              {...buttonKeysBack}
              onClick={() => setSidebarTab('issues')}
              className={`flex-1 px-3 py-2 text-sm font-medium transition-colors relative ${
                sidebarTab === 'issues' ? TAB_ON : TAB_OFF
              }`}
            >
              Issues
              {openIssueCount > 0 && (
                <span className="absolute -top-0.5 right-1 bg-amber-500 text-white text-[0.5625rem] w-4 h-4 rounded-full flex items-center justify-center font-bold">
                  {openIssueCount}
                </span>
              )}
            </button>
          </div>

          {/* Tab content */}
          <div className="flex-1 overflow-hidden flex flex-col">
            {/* Video propagation panel: shows when a propagation is pending or active */}
            <VideoPropagationPanel save={save} />
            {/* Bulk delete by label and range: shows when the toolbar tool is on */}
            <DeleteRangePanel workspaceId={dataset.workspace_id} />
            <div className="flex-1 overflow-hidden">
              {sidebarTab === 'objects' && (
                <ObjectSidebar workspaceId={dataset.workspace_id} sampleId={sample.id} />
              )}
              {sidebarTab === 'labels' && <LabelsSidebar workspaceId={dataset.workspace_id} />}
              {sidebarTab === 'final' && finalSet && (
                <div className="h-full overflow-y-auto">
                  <FinalSetPanel
                    sampleId={sample.id}
                    sampleStatus={sample.status}
                    canManage={finalSet.canManage}
                    onAction={finalSet.onAction}
                  />
                </div>
              )}
              {sidebarTab === 'issues' && (
                <div className="flex flex-col h-full">
                  <ReviewPanel sampleId={sample.id} canResolveAny={canSeeAgreement} />
                  {canSeeAgreement && (
                    <div className="border-t border-zinc-800 dark:border-slate-600">
                      <AgreementPanel sampleId={sample.id} active={!sidebarCollapsed} />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Appearance panel (collapsible at bottom). Open, it is set apart
              from the tabs above (its own shade, a firm edge and a shadow),
              so it reads as a panel that closes rather than more of the list. */}
          <div
            className={
              appearanceCollapsed
                ? 'border-t border-[#f0f0f0] dark:border-slate-700'
                : 'border-t-2 border-slate-300 bg-slate-100 shadow-[0_-6px_12px_-8px_rgba(15,23,42,0.35)] dark:border-slate-600 dark:bg-gray-900 dark:shadow-[0_-6px_12px_-8px_rgba(0,0,0,0.8)]'
            }
          >
            <button
              onClick={() => setAppearanceCollapsed(!appearanceCollapsed)}
              aria-expanded={!appearanceCollapsed}
              className={`w-full px-3 py-2 flex items-center justify-between ${
                appearanceCollapsed
                  ? 'hover:bg-gray-50 dark:hover:bg-gray-700'
                  : 'bg-slate-200/70 hover:bg-slate-200 dark:bg-gray-700/70 dark:hover:bg-gray-700'
              }`}
            >
              <span className="text-sm font-medium text-gray-700 dark:text-gray-200">
                Appearance
              </span>
              {appearanceCollapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </button>

            {!appearanceCollapsed && (
              <div className="px-3 pb-3 space-y-3">
                {/* Color by */}
                <div>
                  <label className="text-xs text-gray-600 mb-1 block dark:text-gray-400">
                    Color by
                  </label>
                  <div className="flex rounded-md border border-gray-300 overflow-hidden dark:border-slate-600">
                    {colorModes.map((mode, idx) => (
                      <button
                        key={mode}
                        onClick={() => setColorBy(mode)}
                        title={
                          mode === 'annotator'
                            ? 'One colour per annotator; the final set in purple'
                            : undefined
                        }
                        className={`flex-1 px-1.5 py-1.5 text-xs transition-colors capitalize ${
                          idx > 0 ? 'border-l border-gray-300 dark:border-slate-600' : ''
                        } ${
                          colorBy === mode
                            ? 'bg-slate-100 text-slate-600 font-medium dark:bg-slate-600 dark:text-white'
                            : 'bg-white text-gray-600 hover:bg-gray-50 dark:bg-gray-900 dark:text-gray-300 dark:hover:bg-gray-700'
                        }`}
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Opacity */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label
                      htmlFor={`${id}-opacity`}
                      className="text-xs text-gray-600 dark:text-gray-400"
                    >
                      Opacity
                    </label>
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      {labelOpacity}%
                    </span>
                  </div>
                  <input
                    id={`${id}-opacity`}
                    type="range"
                    min="0"
                    max="100"
                    value={labelOpacity}
                    {...sliderKeysBack}
                    onChange={(e) => setLabelOpacity(Number(e.target.value))}
                    className="w-full h-1.5 accent-slate-500"
                  />
                </div>

                {/* Show labels text. These controls give the keyboard back to
                    the editor once used; otherwise a focused slider would take
                    the arrow keys and every shortcut, and this checkbox would
                    take Space. */}
                <label className="flex items-center gap-2 cursor-pointer" {...checkboxKeysBack}>
                  <input
                    type="checkbox"
                    checked={showLabelNames}
                    onChange={(e) => setShowLabelNames(e.target.checked)}
                    className="w-4 h-4 accent-slate-500"
                  />
                  <span className="text-xs text-gray-700 dark:text-gray-200">Show labels text</span>
                </label>

                {/* Brightness / Contrast */}
                <div className="pt-2 border-t border-slate-300/70 space-y-2 dark:border-slate-700">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor={`${id}-brightness`}
                        className="text-xs text-gray-600 dark:text-gray-400"
                      >
                        Brightness
                      </label>
                      <span className="text-xs text-gray-500 dark:text-gray-400">
                        {brightness}%
                      </span>
                    </div>
                    <input
                      id={`${id}-brightness`}
                      type="range"
                      min="50"
                      max="150"
                      value={brightness}
                      {...sliderKeysBack}
                      onChange={(e) => setBrightness(Number(e.target.value))}
                      className="w-full h-1.5 accent-slate-500"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor={`${id}-contrast`}
                        className="text-xs text-gray-600 dark:text-gray-400"
                      >
                        Contrast
                      </label>
                      <span className="text-xs text-gray-500 dark:text-gray-400">{contrast}%</span>
                    </div>
                    <input
                      id={`${id}-contrast`}
                      type="range"
                      min="50"
                      max="150"
                      value={contrast}
                      {...sliderKeysBack}
                      onChange={(e) => setContrast(Number(e.target.value))}
                      className="w-full h-1.5 accent-slate-500"
                    />
                  </div>
                  <button
                    onClick={() => {
                      setBrightness(100);
                      setContrast(100);
                      setLabelOpacity(50);
                      setColorBy('label');
                    }}
                    className="w-full py-1 text-xs text-gray-600 hover:text-gray-800 hover:bg-gray-100 rounded dark:text-gray-400 dark:hover:text-gray-100 dark:hover:bg-gray-700"
                  >
                    Reset All
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
