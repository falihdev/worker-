import { z } from "zod"

/**
 * Contrats partagés du Medical AI Live Tutor.
 *
 * Ce fichier est la source unique de vérité : il est importé par Next.js, par
 * le worker Node et par les tests. Toute évolution de structure doit être
 * accompagnée d'un incrément de `PIPELINE_VERSION` (invalidation des caches).
 */

export const BOARD_WIDTH = 1600
export const BOARD_HEIGHT = 900
export const SCHEMA_VERSION = "1.0.0"
/** À incrémenter dès qu'un format compilé change (invalide les caches). */
export const PIPELINE_VERSION = "2026.12.25-1"

/** Limites du matériel importé (alignées sur `MAX_ATTACHMENT_BYTES` du Tuteur IA). */
export const MAX_SOURCE_MATERIALS = 80
export const MAX_SOURCE_MATERIAL_BYTES = 50 * 1024 * 1024

export const SUPPORTED_LANGUAGES = ["fr", "ar", "en"] as const
export const LanguageSchema = z.enum(SUPPORTED_LANGUAGES)
export type Language = z.infer<typeof LanguageSchema>

export const STUDENT_LEVELS = ["L1", "L2", "L3", "M1", "M2"] as const
export const StudentLevelSchema = z.enum(STUDENT_LEVELS)
export type StudentLevel = z.infer<typeof StudentLevelSchema>

export const HexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Couleur hexadécimale #RRGGBB attendue")

// ---------------------------------------------------------------------------
// Commandes du tableau
// ---------------------------------------------------------------------------

export const BOARD_COMMAND_TYPES = [
  "TEXT",
  "TITLE",
  "FORMULA",
  "MOLECULE",
  "REACTION",
  "PATHWAY",
  "ARROW",
  "CIRCLE",
  "ANNOTATION",
  "IMAGE",
  "HIGHLIGHT",
  "ERASE",
] as const
export const BoardCommandTypeSchema = z.enum(BOARD_COMMAND_TYPES)
export type BoardCommandType = z.infer<typeof BoardCommandTypeSchema>

export const BoardPositionSchema = z.object({
  x: z.number().min(0).max(BOARD_WIDTH),
  y: z.number().min(0).max(BOARD_HEIGHT),
  w: z.number().min(20).max(BOARD_WIDTH).optional(),
  h: z.number().min(20).max(BOARD_HEIGHT).optional(),
})
export type BoardPosition = z.infer<typeof BoardPositionSchema>

export const BoardStyleSchema = z.object({
  color: HexColorSchema.optional(),
  accent: HexColorSchema.optional(),
  fill: HexColorSchema.optional(),
  fontSize: z.number().min(12).max(120).optional(),
  handwriting: z.boolean().optional(),
  font: z.enum(["caveat", "amiri", "sans", "serif"]).optional(),
  strokeWidth: z.number().min(1).max(14).optional(),
  roughness: z.number().min(0).max(3).optional(),
  align: z.enum(["left", "center", "right"]).optional(),
})
export type BoardStyle = z.infer<typeof BoardStyleSchema>
export type ResolvedBoardStyle = Required<Omit<BoardStyle, "accent" | "fill">> & {
  accent?: string
  fill?: string
}

export const BOARD_ANIMATION_TYPES = ["write", "draw", "fade", "stamp", "none"] as const
export const BoardAnimationTypeSchema = z.enum(BOARD_ANIMATION_TYPES)
export type BoardAnimationType = z.infer<typeof BoardAnimationTypeSchema>

export const BoardAnimationSchema = z.object({
  type: BoardAnimationTypeSchema,
  durationMs: z.number().int().min(100).max(60_000).optional(),
})
export type BoardAnimation = z.infer<typeof BoardAnimationSchema>

export const GroundingKindSchema = z.enum(["source", "complement", "uncertain"])
export type GroundingKind = z.infer<typeof GroundingKindSchema>

export const GroundingSchema = z.object({
  kind: GroundingKindSchema,
  sourceRefs: z.array(z.string().min(1).max(60)).max(8).default([]),
  quote: z.string().max(500).optional(),
})
export type Grounding = z.infer<typeof GroundingSchema>

export const PATHWAY_IDS = [
  "glycolysis",
  "krebs",
  "respiratory_chain",
  "gluconeogenesis",
  "lipid_metabolism",
  "amino_acid_metabolism",
] as const
export const PathwayIdSchema = z.enum(PATHWAY_IDS)
export type PathwayId = z.infer<typeof PathwayIdSchema>

export const ArrowPointSchema = z.object({
  x: z.number().min(0).max(BOARD_WIDTH),
  y: z.number().min(0).max(BOARD_HEIGHT),
})
export type ArrowPoint = z.infer<typeof ArrowPointSchema>

export const MoleculeContentSchema = z.object({
  smiles: z.string().min(1).max(500),
  label: z.string().max(120).optional(),
  /** Indices d'atomes dans le SMILES d'origine (pas le SMILES canonique). */
  highlightAtoms: z.array(z.number().int().min(0).max(300)).max(60).optional(),
  /** Paires d'indices d'atomes (liaisons) dans le SMILES d'origine. */
  highlightBonds: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).max(60).optional(),
  highlightGroups: z
    .array(
      z.object({
        name: z.string().min(1).max(60),
        atoms: z.array(z.number().int().min(0)).max(60).optional(),
        bonds: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).max(60).optional(),
        color: HexColorSchema.optional(),
      }),
    )
    .max(6)
    .optional(),
})

export type MoleculeContent = z.infer<typeof MoleculeContentSchema>
export type PathwayContent = z.infer<typeof PathwayContentSchema>
export type ArrowContent = z.infer<typeof ArrowContentSchema>
export type CircleContent = z.infer<typeof CircleContentSchema>
export type AnnotationContent = z.infer<typeof AnnotationContentSchema>
export type ImageContent = z.infer<typeof ImageContentSchema>
export type HighlightContent = z.infer<typeof HighlightContentSchema>
export type EraseContent = z.infer<typeof EraseContentSchema>

export const PathwayContentSchema = z.object({
  pathwayId: PathwayIdSchema,
  focusStepIds: z.array(z.string().min(1).max(60)).max(30).optional(),
  title: z.string().max(120).optional(),
})

export const ArrowContentSchema = z.object({
  from: ArrowPointSchema,
  to: ArrowPointSchema,
  label: z.string().max(80).optional(),
  curve: z.enum(["straight", "curved", "elbow"]).optional(),
})

export const CircleContentSchema = z.object({
  targetCommandId: z.string().min(1).max(60),
  padding: z.number().min(4).max(80).optional(),
  label: z.string().max(80).optional(),
})

export const AnnotationContentSchema = z.object({
  text: z.string().min(1).max(240),
  targetCommandId: z.string().min(1).max(60).optional(),
  placement: z.enum(["above", "below", "left", "right", "free"]).optional(),
})

export const ImageContentSchema = z.object({
  assetId: z.string().min(1).max(80),
  alt: z.string().max(200).default("Illustration"),
  fit: z.enum(["contain", "cover"]).optional(),
})

export const HighlightContentSchema = z.object({
  targetCommandId: z.string().min(1).max(60),
  style: z.enum(["marker", "underline", "box", "circle", "strike"]).optional(),
  color: HexColorSchema.optional(),
})

export const EraseContentSchema = z
  .object({
    targetCommandIds: z.array(z.string().min(1).max(60)).max(60).optional(),
    scope: z.enum(["lesson", "live", "all"]).optional(),
  })
  .refine(
    (value) => Boolean(value.targetCommandIds?.length || value.scope),
    "ERASE exige targetCommandIds ou scope",
  )

const baseCommandFields = {
  /** Identifiant unique dans le cours (ou dans une réponse LIVE). */
  id: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "Identifiant de commande invalide"),
  position: BoardPositionSchema,
  style: BoardStyleSchema.optional(),
  animation: BoardAnimationSchema.optional(),
  layer: z.enum(["lesson", "live"]).optional(),
  grounding: GroundingSchema.optional(),
  /** Groupe d'apparition (les commandes d'un même groupe sont planifiées ensemble). */
  groupId: z.string().min(1).max(48).optional(),
}

/** Phrase de la narration au début de laquelle la commande doit apparaître. */
const cueField = { cue: z.string().min(1).max(240).optional() }

function commandVariant<T extends BoardCommandType, C extends z.ZodTypeAny>(type: T, content: C) {
  return z.object({
    ...baseCommandFields,
    ...cueField,
    type: z.literal(type),
    content,
  })
}

const TextCommandSchema = commandVariant("TEXT", z.string().min(1).max(700))
const TitleCommandSchema = commandVariant("TITLE", z.string().min(1).max(180))
const FormulaCommandSchema = commandVariant("FORMULA", z.string().min(1).max(500))
const MoleculeCommandSchema = commandVariant("MOLECULE", MoleculeContentSchema)
const ReactionCommandSchema = commandVariant("REACTION", z.string().min(1).max(500))
const PathwayCommandSchema = commandVariant("PATHWAY", PathwayContentSchema)
const ArrowCommandSchema = commandVariant("ARROW", ArrowContentSchema)
const CircleCommandSchema = commandVariant("CIRCLE", CircleContentSchema)
const AnnotationCommandSchema = commandVariant("ANNOTATION", AnnotationContentSchema)
const ImageCommandSchema = commandVariant("IMAGE", ImageContentSchema)
const HighlightCommandSchema = commandVariant("HIGHLIGHT", HighlightContentSchema)
const EraseCommandSchema = commandVariant("ERASE", EraseContentSchema)

export const DraftBoardCommandSchema = z.discriminatedUnion("type", [
  TextCommandSchema,
  TitleCommandSchema,
  FormulaCommandSchema,
  MoleculeCommandSchema,
  ReactionCommandSchema,
  PathwayCommandSchema,
  ArrowCommandSchema,
  CircleCommandSchema,
  AnnotationCommandSchema,
  ImageCommandSchema,
  HighlightCommandSchema,
  EraseCommandSchema,
])
type TextCommand = z.infer<typeof TextCommandSchema>
type TitleCommand = z.infer<typeof TitleCommandSchema>
type FormulaCommand = z.infer<typeof FormulaCommandSchema>
type MoleculeCommand = z.infer<typeof MoleculeCommandSchema>
type ReactionCommand = z.infer<typeof ReactionCommandSchema>
type PathwayCommand = z.infer<typeof PathwayCommandSchema>
type ArrowCommand = z.infer<typeof ArrowCommandSchema>
type CircleCommand = z.infer<typeof CircleCommandSchema>
type AnnotationCommand = z.infer<typeof AnnotationCommandSchema>
type ImageCommand = z.infer<typeof ImageCommandSchema>
type HighlightCommand = z.infer<typeof HighlightCommandSchema>
type EraseCommand = z.infer<typeof EraseCommandSchema>

/**
 * Union explicite des variantes : `z.infer` d'un `discriminatedUnion` Zod 4 à
 * douze membres se réduit au premier membre avec certaines versions de
 * TypeScript. Le schéma runtime reste `DraftBoardCommandSchema`.
 */
export type DraftBoardCommand =
  | TextCommand
  | TitleCommand
  | FormulaCommand
  | MoleculeCommand
  | ReactionCommand
  | PathwayCommand
  | ArrowCommand
  | CircleCommand
  | AnnotationCommand
  | ImageCommand
  | HighlightCommand
  | EraseCommand

export type BoardCommandSpecific =
  | TextCommand
  | TitleCommand
  | FormulaCommand
  | MoleculeCommand
  | ReactionCommand
  | PathwayCommand
  | ArrowCommand
  | CircleCommand
  | AnnotationCommand
  | ImageCommand
  | HighlightCommand
  | EraseCommand

export const BoardCommandSchema = DraftBoardCommandSchema
export type BoardCommand = DraftBoardCommand

// ---------------------------------------------------------------------------
// Script généré par le LLM
// ---------------------------------------------------------------------------

const IdSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "Identifiant invalide")

export const ScriptBeatSchema = z.object({
  id: IdSchema,
  speech: z.string().min(8).max(900),
  /** Extraits du cours source qui fondent cette phrase (obligatoire). */
  sourceRefs: z.array(z.string().min(1).max(60)).min(1).max(6),
  pauseAfterMs: z.number().int().min(0).max(2000).optional(),
  commands: z.array(DraftBoardCommandSchema).max(10).default([]),
})
export type ScriptBeat = z.infer<typeof ScriptBeatSchema>

export const ScriptSceneSchema = z.object({
  id: IdSchema,
  title: z.string().min(2).max(140),
  beats: z.array(ScriptBeatSchema).min(1).max(16),
})
export type ScriptScene = z.infer<typeof ScriptSceneSchema>

export const ScriptChapterSchema = z.object({
  id: IdSchema,
  title: z.string().min(2).max(140),
  summary: z.string().max(600).default(""),
  scenes: z.array(ScriptSceneSchema).min(1).max(8),
})
export type ScriptChapter = z.infer<typeof ScriptChapterSchema>

export const GeneratedScriptSchema = z.object({
  title: z.string().min(2).max(160),
  chapters: z.array(ScriptChapterSchema).min(1).max(8),
})
export type GeneratedScript = z.infer<typeof GeneratedScriptSchema>

// ---------------------------------------------------------------------------
// Narration, chunks et cours compilé
// ---------------------------------------------------------------------------

export const BookmarkSchema = z.object({
  mark: z.string().min(1).max(80),
  /** Position dans le chunk audio (ms). */
  atMs: z.number().min(0),
  kind: z.enum(["scene", "beat", "command"]).default("command"),
  commandId: z.string().optional(),
  beatId: z.string().optional(),
})
export type NarrationBookmark = z.infer<typeof BookmarkSchema>

export const CompiledChunkSchema = z.object({
  id: z.string(),
  sceneId: z.string(),
  chapterId: z.string(),
  title: z.string(),
  beatIds: z.array(z.string()),
  audioAssetId: z.string(),
  /** Position absolue du chunk dans la conférence (ms). */
  startMs: z.number().min(0),
  /** Durée du chunk dans la timeline (ms) — identique à la durée audio. */
  durationMs: z.number().min(0),
  endMs: z.number().min(0),
  transcript: z.string(),
  /** Horodatages dans le chunk (relatifs au début du chunk). */
  bookmarks: z.array(BookmarkSchema),
})
export type CompiledChunk = z.infer<typeof CompiledChunkSchema>

export const CompiledBeatSchema = z.object({
  id: z.string(),
  sceneId: z.string(),
  chapterId: z.string(),
  index: z.number().int().min(0),
  speech: z.string(),
  sourceRefs: z.array(z.string()),
  chunkId: z.string(),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  bookmarkAtMs: z.number().min(0),
})
export type CompiledBeat = z.infer<typeof CompiledBeatSchema>

export const CompiledChapterSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  index: z.number().int().min(0),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  sceneIds: z.array(z.string()),
})
export type CompiledChapter = z.infer<typeof CompiledChapterSchema>

export const CompiledSceneSchema = z.object({
  id: z.string(),
  chapterId: z.string(),
  title: z.string(),
  index: z.number().int().min(0),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  chunkId: z.string(),
  beatIds: z.array(z.string()),
})
export type CompiledScene = z.infer<typeof CompiledSceneSchema>

export const BoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number().min(0),
  h: z.number().min(0),
})
export type Box = z.infer<typeof BoxSchema>

/**
 * Commande compilée : même contenu que la commande générée, plus sa géométrie
 * finale, son instant de déclenchement (bookmark réel) et ses références
 * d'assets pré-rendus côté worker.
 */
export const CompiledBoardCommandSchema = z.object({
  ...DraftBoardCommandSchema.options[0].omit({ cue: true }).shape,
  type: BoardCommandTypeSchema,
  layer: z.enum(["lesson", "live"]),
  content: z.unknown(),
  position: z.object({
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
  }),
  box: BoxSchema.nullable(),
  triggerAtMs: z.number().min(0),
  durationMs: z.number().min(0),
  /** Asset pré-rendu (SVG molécule, layout de voie, image, audio…). */
  assetId: z.string().optional(),
  resolvedStyle: z.object({
    color: z.string(),
    accent: z.string().optional(),
    fill: z.string().optional(),
    fontSize: z.number(),
    handwriting: z.boolean(),
    font: z.enum(["caveat", "amiri", "sans", "serif"]),
    strokeWidth: z.number(),
    roughness: z.number(),
    align: z.enum(["left", "center", "right"]),
  }),
  resolvedAnimation: z.object({
    type: BoardAnimationTypeSchema,
    durationMs: z.number().min(0),
  }),
})
export type CompiledBoardCommand = z.infer<typeof CompiledBoardCommandSchema>

export const MoleculeAssetSchema = z.object({
  svg: z.string(),
  width: z.number(),
  height: z.number(),
  smiles: z.string(),
})
export type MoleculeAsset = z.infer<typeof MoleculeAssetSchema>

export const PathwayNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["metabolite", "enzyme", "cofactor", "complex", "product"]),
  detail: z.string().optional(),
})
export type PathwayNode = z.infer<typeof PathwayNodeSchema>

export const PathwayRegulatorSchema = z.object({
  target: z.string(),
  kind: z.enum(["activator", "inhibitor"]),
  label: z.string(),
})
export type PathwayRegulator = z.infer<typeof PathwayRegulatorSchema>

export const PathwayStepSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  enzyme: z.string().optional(),
  /** Métabolites affichés sur la flèche (cofacteurs, ATP/ADP, NAD+/NADH…). */
  cofactors: z.array(z.string()).optional(),
  reversible: z.boolean().optional(),
  detail: z.string().optional(),
  regulators: z.array(PathwayRegulatorSchema).optional(),
})
export type PathwayStep = z.infer<typeof PathwayStepSchema>

export const PathwayLinkSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  kind: z.enum(["activation", "inhibition", "transport", "connection"]).default("connection"),
})
export type PathwayLink = z.infer<typeof PathwayLinkSchema>

export const PathwayDataSchema = z.object({
  id: PathwayIdSchema,
  /** Version de relecture humaine du contenu scientifique. */
  version: z.string(),
  title: z.string(),
  titleAr: z.string().optional(),
  titleEn: z.string().optional(),
  compartment: z.string(),
  summary: z.string(),
  nodes: z.array(PathwayNodeSchema).min(2).max(80),
  steps: z.array(PathwayStepSchema).min(1).max(60),
  links: z.array(PathwayLinkSchema).max(60).default([]),
})
export type PathwayData = z.infer<typeof PathwayDataSchema>

export const PathwayLayoutNodeSchema = z.object({
  id: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
})
export const PathwayLayoutEdgeSchema = z.object({
  id: z.string(),
  stepId: z.string().optional(),
  linkId: z.string().optional(),
  /** Points absolus du tracé calculé par ELK. */
  points: z.array(z.object({ x: z.number(), y: z.number() })),
  labels: z
    .array(z.object({ x: z.number(), y: z.number(), text: z.string(), kind: z.string().optional() }))
    .optional(),
})
export const PathwayLayoutSchema = z.object({
  width: z.number(),
  height: z.number(),
  algorithm: z.string(),
  nodes: z.array(PathwayLayoutNodeSchema),
  edges: z.array(PathwayLayoutEdgeSchema),
})
export type PathwayLayoutNode = z.infer<typeof PathwayLayoutNodeSchema>
export type PathwayLayoutEdge = z.infer<typeof PathwayLayoutEdgeSchema>
export type PathwayLayout = z.infer<typeof PathwayLayoutSchema>
export type PathwayLayoutAsset = { pathway: PathwayData; layout: PathwayLayout }

/** Assets pré-rendus côté worker pour les commandes LIVE (molécules, voies). */
export const LiveAssetsBundleSchema = z.object({
  molecules: z.record(z.string(), MoleculeAssetSchema).default({}),
  pathways: z.record(z.string(), z.object({ pathway: PathwayDataSchema, layout: PathwayLayoutSchema })).default({}),
})
export type LiveAssetsBundle = z.infer<typeof LiveAssetsBundleSchema>

export const LectureAssetsSchema = z.object({
  molecules: z.record(z.string(), MoleculeAssetSchema).default({}),
  pathways: z.record(z.string(), z.object({ pathway: PathwayDataSchema, layout: PathwayLayoutSchema })).default({}),
  images: z.record(z.string(), z.object({ alt: z.string().default("Illustration") })).default({}),
  /** Métadonnées audio uniquement ; les URLs signées sont ajoutées par l'API. */
  audio: z.record(z.string(), z.object({ durationMs: z.number().min(0), mimeType: z.string() })).default({}),
})
export type LectureAssets = z.infer<typeof LectureAssetsSchema>

export const VoiceProfileSchema = z.object({
  voiceName: z.string(),
  locale: z.string(),
  gender: z.enum(["female", "male"]).optional(),
  rate: z.number().min(-50).max(100).default(0),
  pitch: z.number().min(-50).max(50).default(0),
  fallbackUsed: z.boolean().default(false),
})
export type VoiceProfile = z.infer<typeof VoiceProfileSchema>

export const ValidationReportSchema = z.object({
  passed: z.boolean(),
  errors: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  repaired: z.boolean().default(false),
  sourceCoverage: z.number().min(0).max(1).default(0),
  checkedAt: z.string(),
})
export type ValidationReport = z.infer<typeof ValidationReportSchema>

export const CompiledLectureSchema = z.object({
  schemaVersion: z.string(),
  pipelineVersion: z.string(),
  title: z.string(),
  language: LanguageSchema,
  level: StudentLevelSchema,
  sourceHash: z.string(),
  voice: VoiceProfileSchema,
  chapters: z.array(CompiledChapterSchema).min(1),
  scenes: z.array(CompiledSceneSchema).min(1),
  beats: z.array(CompiledBeatSchema).min(1),
  chunks: z.array(CompiledChunkSchema).min(1),
  commands: z.array(CompiledBoardCommandSchema),
  assets: LectureAssetsSchema,
  validation: ValidationReportSchema,
  durationMs: z.number().min(0),
  compiledAt: z.string(),
})
export type CompiledLecture = z.infer<typeof CompiledLectureSchema>

/** Manifeste renvoyé au navigateur : URLs signées éphémères ajoutées par l'API. */
export type HydratedLecture = CompiledLecture & {
  media: {
    audioUrls: Record<string, string>
    imageUrls: Record<string, string>
  }
}

// ---------------------------------------------------------------------------
// Sources & API
// ---------------------------------------------------------------------------

export const SourceBlockInputSchema = z.object({
  label: z.string().min(1).max(200),
  page: z.number().int().min(1).max(5000).optional(),
  text: z.string().min(1),
})
export const SourceBlockSchema = SourceBlockInputSchema.extend({
  id: z.string().min(1).max(24),
  text: z.string().min(1).max(40_000),
})
export type SourceBlock = z.infer<typeof SourceBlockSchema>

/**
 * Fichier du matériel de cours téléversé dans Supabase Storage
 * (`live-tutor-assets`) et transmis au worker pour la Files API de Gemini.
 */
export const SourceMaterialInputSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  sizeBytes: z.number().int().min(1).max(MAX_SOURCE_MATERIAL_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i, "Empreinte SHA-256 attendue"),
  storagePath: z.string().min(1).max(400),
})
export type SourceMaterialInput = z.infer<typeof SourceMaterialInputSchema>

export const SourceMaterialSchema = SourceMaterialInputSchema.extend({
  id: z.string().regex(/^m\d{1,3}$/, "Identifiant de matériel m1, m2… attendu"),
})
export type SourceMaterial = z.infer<typeof SourceMaterialSchema>

export const CreateSourceRequestSchema = z
  .object({
    title: z.string().min(2).max(160),
    language: LanguageSchema,
    level: StudentLevelSchema,
    blocks: z.array(SourceBlockInputSchema).max(12).default([]),
    materials: z.array(SourceMaterialInputSchema).max(MAX_SOURCE_MATERIALS).optional(),
    /** Réglages vocaux optionnels (bornés). */
    voiceRate: z.number().min(-30).max(40).optional(),
    voicePitch: z.number().min(-20).max(20).optional(),
  })
  .refine((value) => value.blocks.length > 0 || (value.materials?.length ?? 0) > 0, {
    message: "Au moins un bloc de texte ou une pièce jointe est requis",
    path: ["blocks"],
  })
export type CreateSourceRequest = z.infer<typeof CreateSourceRequestSchema>

export const CreateQuestionRequestSchema = z
  .object({
    text: z.string().trim().min(2).max(1500).optional(),
    /** Audio webm/ogg/wav encodé en base64 (max ~12 s à 64 kbps ≈ 120 Ko). */
    audioBase64: z.string().max(8_000_000).optional(),
    audioMime: z.string().max(80).optional(),
    snapshot: z
      .object({
        playheadMs: z.number().min(0),
        chunkId: z.string().max(80).nullable().optional(),
        beatId: z.string().max(80).nullable().optional(),
      })
      .optional(),
  })
  .refine((value) => Boolean(value.text || value.audioBase64), "Question texte ou audio requise")
export type CreateQuestionRequest = z.infer<typeof CreateQuestionRequestSchema>

export const UpdateSessionRequestSchema = z.object({
  playheadMs: z.number().min(0),
  chapterId: z.string().max(80).nullable().optional(),
  sceneId: z.string().max(80).nullable().optional(),
  beatId: z.string().max(80).nullable().optional(),
  playbackRate: z.number().min(0.5).max(2).optional(),
  liveSnapshot: z.record(z.string(), z.unknown()).optional(),
})
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>

export const JobKindSchema = z.enum(["prepare_course", "answer_question"])
export type JobKind = z.infer<typeof JobKindSchema>

export const JobStatusSchema = z.enum(["queued", "running", "completed", "failed"])
export type JobStatus = z.infer<typeof JobStatusSchema>

export const QuestionStatusSchema = z.enum([
  "queued",
  "transcribing",
  "thinking",
  "speaking",
  "completed",
  "failed",
])
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>

export const PREPARE_STEPS = [
  "queued",
  "extracting",
  "generating_script",
  "validating",
  "rendering_assets",
  "synthesizing_voice",
  "compiling",
  "completed",
] as const
export type PrepareStep = (typeof PREPARE_STEPS)[number]

export const JobProgressSchema = z.object({
  step: z.string(),
  percent: z.number().min(0).max(100),
  detail: z.string().optional(),
})
export type JobProgress = z.infer<typeof JobProgressSchema>

// ---------------------------------------------------------------------------
// Réponses LIVE
// ---------------------------------------------------------------------------

export const LiveAnswerSegmentSchema = z.object({
  index: z.number().int().min(0),
  kind: z.enum(["direct", "elaboration", "check"]),
  transcript: z.string(),
  audioAssetId: z.string(),
  audioDurationMs: z.number().min(0),
  bookmarks: z.array(BookmarkSchema).default([]),
  commands: z.array(CompiledBoardCommandSchema).default([]),
  /** Assets pré-rendus côté worker pour les commandes LIVE (molécules, voies). */
  assets: LiveAssetsBundleSchema.default({ molecules: {}, pathways: {} }),
})
export type LiveAnswerSegment = z.infer<typeof LiveAnswerSegmentSchema>

export const LiveAnswerDraftSchema = z.object({
  segments: z
    .array(
      z.object({
        kind: z.enum(["direct", "elaboration", "check"]),
        speech: z.string().min(5).max(1200),
        commands: z.array(DraftBoardCommandSchema).max(8).default([]),
      }),
    )
    .min(1)
    .max(3),
  checkQuestion: z.string().max(400).optional(),
})
export type LiveAnswerDraft = z.infer<typeof LiveAnswerDraftSchema>

export type SignedAnswerSegment = LiveAnswerSegment & { audioUrl: string }

export type QuestionView = {
  id: string
  sessionId: string
  courseId: string
  text: string | null
  transcript: string | null
  detectedLanguage: string | null
  status: QuestionStatus
  segments: SignedAnswerSegment[]
  checkQuestion: string | null
  error: string | null
  createdAt: string
  latency: {
    sttMs?: number
    llmMs?: number
    firstSegmentMs?: number
    totalMs?: number
  } | null
}

export type CourseSummary = {
  id: string
  sourceId: string
  title: string
  language: Language
  level: StudentLevel
  status: "preparing" | "ready" | "failed"
  durationMs: number
  createdAt: string
  updatedAt: string
  error?: string | null
  latestJobId?: string | null
  progress?: JobProgress | null
}

export type LiveTutorConfig = {
  worker: { configured: boolean; reachable: boolean }
  voice: { configured: boolean }
  storage: { configured: boolean }
}
