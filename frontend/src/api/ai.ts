/**
 * The AI service's client, re-exported from the modules it is made of:
 * aiClient (transport and errors), aiSession (workspace, readiness, page
 * exit), aiWarmup, aiSegment, aiPropagation, aiTraining, aiFinetune and
 * aiDetector.
 */
export { AIServiceError, isMissingFinetuneModel } from './aiClient';
export { aiBaseModelNow, releaseSession, setAiBaseModel, setAiWorkspaceId } from './aiSession';
export {
  AIModelUnavailable,
  assertAIUsable,
  ensureAIReady,
  getAIStatus,
  getSystemStats,
  preloadBaseModel,
} from './aiWarmup';
export { segmentWithPoints } from './aiSegment';
export {
  addVideoPrompt,
  closeVideoSession,
  fetchPropagationLimit,
  initVideoSession,
  propagateVideo,
  PropagationAborted,
} from './aiPropagation';
export {
  describeTrainedModel,
  detectorRunningHere,
  fetchCurrentTraining,
  fetchTrainingExamples,
  finetuneRunningHere,
  finetuneStatusGivesUp,
  finishTraining,
  type ClipSource,
  type CurrentTraining,
  type TrainingPerson,
  type SampleLayer,
  type TrainingSampleExamples,
  type TrainingSource,
} from './aiTraining';
export {
  BASE_SIZES,
  cancelFinetune,
  deleteFinetuneModel,
  downloadFinetuneModel,
  getFinetuneStatus,
  getModelChoice,
  listFinetuneModels,
  setFinetuneModelActive,
  setModelChoice,
  startFinetune,
  type BaseSize,
  type EvalSummary,
  type FinetuneEvaluation,
  type FinetuneJob,
  type FinetuneModel,
  type FinetuneSize,
  type ModelChoice,
  type ModelUse,
  type Sam2Size,
} from './aiFinetune';
export {
  cancelDetectorTraining,
  deleteDetector,
  downloadDetector,
  getDetectorChoice,
  getDetectorStatus,
  listDetectors,
  setDetectorChoice,
  startDetectorTraining,
  type DetectorChoice,
  type DetectorFrame,
  type DetectorJob,
  type DetectorModel,
  type DetectorSize,
} from './aiDetector';
export { captureFrameAsBase64 } from '../lib/frameCapture';
