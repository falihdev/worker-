import {
  GeneratedScriptSchema,
  LiveAnswerDraftSchema,
  type DraftBoardCommand,
  type GeneratedScript,
  type Language,
  type LiveAnswerDraft,
  type ScriptBeat,
  type ScriptChapter,
  type ScriptScene,
  type SourceBlock,
  type SourceMaterial,
  type StudentLevel,
} from "../contracts"
import type { InterruptionContext } from "../timeline"
import { getPathway, listPathwayIds, pathwayTitle } from "../pathways"
import { extractJsonObject, type LLMClient, type LLMJsonAttachment } from "./gemini"
import {
  MAX_CHAPTERS_PER_COURSE,
  validateGeneratedScript,
  validateLiveCommands,
  type ScriptValidationResult,
} from "./scientific-validation"

/**
 * LLMScriptGenerator
 *
 * Couche abstraite au-dessus du LLM (Gemini en production, fake en test).
 * Elle construit les prompts, impose le format JSON, répare les sorties
 * invalides (erreurs de schéma ou de validation scientifique) et renvoie un
 * script / une réponse LIVE prêts à être compilés.
 */

export const MAX_JSON_ATTEMPTS = 3

export class ScriptGenerationError extends Error {
  readonly errors: string[]
  constructor(message: string, errors: string[] = []) {
    super(message)
    this.name = "ScriptGenerationError"
    this.errors = errors
  }
}

export interface ScriptGenerationInput {
  title: string
  language: Language
  level: StudentLevel
  blocks: SourceBlock[]
  /** Descripteurs du matériel importé (PDF, images, documents rendus…). */
  materials?: SourceMaterial[]
  /** Octets des pièces jointes, dans le même ordre que `materials`. */
  attachments?: LLMJsonAttachment[]
  /** Nombre maximal de tentatives (réparations incluses). */
  maxAttempts?: number
  /** Suivi lisible de la génération (téléversements, tentatives, échecs Gemini). */
  onProgress?: (detail: string) => void
}

export interface ScriptGenerationResult {
  script: GeneratedScript
  model: string
  attempts: number
  repaired: boolean
  validation: ScriptValidationResult
}

export interface LiveAnswerGenerationInput {
  question: string
  courseTitle: string
  courseLanguage: Language
  level: StudentLevel
  context: InterruptionContext
  /** Langue détectée de la question (STT ou heuristique). */
  questionLanguageHint?: Language | null
}

export interface LiveAnswerGenerationResult {
  draft: LiveAnswerDraft
  model: string
  answerLanguage: Language
  attempts: number
}

// ---------------------------------------------------------------------------
// Catalogue des voies pour les prompts
// ---------------------------------------------------------------------------

let cachedCatalog: string | null = null

export function pathwayCatalogForPrompt(): string {
  if (cachedCatalog) return cachedCatalog
  const lines: string[] = []
  for (const id of listPathwayIds()) {
    const pathway = getPathway(id)
    lines.push(`### ${id} — ${pathwayTitle(pathway, "fr")} (${pathway.compartment})`)
    lines.push(`Résumé : ${pathway.summary}`)
    lines.push(`Nœuds : ${pathway.nodes.map((node) => `${node.id}=${node.label}`).join(" ; ")}`)
    lines.push(
      `Étapes : ${pathway.steps
        .map(
          (step) =>
            `${step.id}: ${step.from}→${step.to}${step.enzyme ? ` [${step.enzyme}]` : ""}`,
        )
        .join(" ; ")}`,
    )
    if (pathway.links.length) {
      lines.push(`Liens : ${pathway.links.map((link) => `${link.id}: ${link.from}→${link.to} (${link.kind})`).join(" ; ")}`)
    }
    lines.push("")
  }
  cachedCatalog = lines.join("\n")
  return cachedCatalog
}

const COMMAND_HELP = `
Types de commandes et contenu exact :
- TEXT : content = chaîne (≤ 700 caractères). Pour les explications courtes, listes (- ...).
- TITLE : content = chaîne (≤ 180 caractères).
- FORMULA : content = LaTeX KaTeX SANS délimiteurs $ ni $$ (ex. "\\\\Delta G^\\\\circ = -RT \\\\ln K").
- REACTION : content = LaTeX avec \\\\ce{...} (mhchem), sans $ (ex. "\\\\ce{ATP + H2O -> ADP + Pi}").
- MOLECULE : content = { "smiles": "...", "label": "...", "highlightAtoms"?: [indices], "highlightBonds"?: [[a,b]], "highlightGroups"?: [{ "name", "atoms"?: [...], "bonds"?: [[a,b]], "color"?: "#rrggbb" }] }.
  Les indices d'atomes se comptent dans l'ordre du SMILES fourni (0 = premier atome). Les paires de highlightBonds doivent correspondre à des liaisons réellement présentes. Vérifie la validité chimique du SMILES.
- PATHWAY : content = { "pathwayId": "glycolysis|krebs|respiratory_chain|gluconeogenesis|lipid_metabolism|amino_acid_metabolism", "focusStepIds"?: [ids d'étapes existants], "title"?: "..." }.
- ARROW : content = { "from": { "x", "y" }, "to": { "x", "y" }, "label"?, "curve"?: "straight|curved|elbow" }.
- CIRCLE : content = { "targetCommandId": "<id d'une commande antérieure TEXT/TITLE/FORMULA/MOLECULE/IMAGE/PATHWAY/ANNOTATION>", "padding"?, "label"? }.
- ANNOTATION : content = { "text": "...", "targetCommandId"?, "placement"?: "above|below|left|right|free" }.
- HIGHLIGHT : content = { "targetCommandId": "<id antérieur>", "style"?: "marker|underline|box|circle|strike", "color"?: "#rrggbb" }.
- ERASE : content = { "targetCommandIds"?: [ids antérieurs], "scope"?: "lesson|live|all" }. N'efface que ce qui doit disparaître.
- IMAGE : INTERDIT (aucune image disponible).

Chaque commande : { "id": identifiant unique commençant par une lettre (a-z, A-Z, 0-9, _ , -), "type", "position": { "x", "y", "w"?, "h"? }, "content", "cue"?, "grounding"?, "layer": "lesson", "style"?, "animation"? }.
- Repère du tableau : 1600 × 900, marges 44 px. x va vers la droite, y vers le bas.
- "cue" : extrait EXACT (sans modifier un seul caractère) de la narration du même beat, placé juste avant le mot où la commande doit apparaître (ex. cue = "L'hexokinase" ou "consomme"). La commande s'affiche au moment exact où le professeur prononce ce cue. Sans cue, elle s'affiche au début du beat.
- "grounding" : { "kind": "source" | "complement" | "uncertain", "sourceRefs": [ids des extraits], "quote"? }. Utilise "source" pour ce qui vient du cours (avec les ids), "complement" pour un ajout pédagogique général sûr (sans l'attribuer à la source), "uncertain" si tu n'es pas sûr. N'invente jamais de chiffre, de posologie ou de fait absent de la source sans le marquer "complement" ou "uncertain".
- "layer" vaut toujours "lesson" pour un cours.
- "style" : { "color"?, "accent"?, "fill"?, "fontSize"?, "handwriting"?, "font"?: "caveat|amiri|sans|serif", "strokeWidth"?, "roughness"?, "align"? }.
- "animation" : { "type": "write|draw|fade|stamp|none", "durationMs"? }.
`

/** Affiche les extraits sans jamais tronquer : la couverture intégrale est obligatoire. */
function formatBlocksForPrompt(blocks: SourceBlock[]): string {
  return blocks
    .map(
      (block) =>
        `[${block.id}] ${block.label}${block.page ? ` (page ${block.page})` : ""}\n<<<\n${block.text}\n>>>`,
    )
    .join("\n\n")
}

const LANGUAGE_NAMES: Record<Language, string> = {
  fr: "français",
  ar: "arabe (arabe standard moderne, registre académique ; les termes scientifiques français/latins comme ATP, NADH, glycolyse peuvent être cités)",
  en: "anglais",
}

export interface PassBudgets {
  chapters: number
  beats: number
  commands: number
  speechChars: number
}

export function budgetsForPassCount(passCount: number): PassBudgets {
  const passes = Math.max(1, passCount)
  return {
    chapters: Math.max(1, Math.min(3, Math.floor(MAX_CHAPTERS_PER_COURSE / passes))),
    beats: Math.min(28, Math.max(8, Math.floor(150 / passes))),
    commands: Math.min(140, Math.max(40, Math.floor(600 / passes))),
    speechChars: Math.min(8_500, Math.max(2_400, Math.floor(56_000 / passes))),
  }
}

function buildScriptSystemPrompt(language: Language, level: StudentLevel, budgets: PassBudgets): string {
  const langName = LANGUAGE_NAMES[language]
  return `Tu es un professeur de médecine et de biochimie qui prépare un cours filmé pour un tableau blanc interactif (« Medical AI Live Tutor »).
Tu écris un script de narration ORALE en ${langName}, niveau ${level}, accompagné de commandes de tableau qui s'affichent exactement quand le professeur prononce certains mots.

RÈGLES PÉDAGOGIQUES
- Structure : 1 à ${budgets.chapters} chapitre(s), chaque chapitre 1 à 3 scènes, chaque scène 2 à 4 beats (un beat = une prise de parole continue de 2 à 5 phrases, 25 à 80 mots).
- TOTAL pour cette partie : au plus ${budgets.beats} beats, ${budgets.commands} commandes et ${budgets.speechChars} caractères de narration.
- COUVERTURE INTÉGRALE : TOUS les identifiants d'extraits ([s1], [s2]…) et de pièces jointes ([m1], [m2]…) fournis dans le cours source doivent être expliqués et cités au moins une fois dans "sourceRefs". N'invente et n'utilise aucun identifiant absent de cette liste : les autres parties du cours sont traitées séparément.
- Chaque beat est ancré dans le cours fourni : "sourceRefs" contient au moins un identifiant réellement utilisé dans ce beat.
- Explique progressivement tout le contenu fourni, sans le résumer ni l'omettre : définitions, étapes, mécanismes, le pourquoi (régulation, bilan, clinique), et transitions. Phrases courtes et naturelles à l'oral.
- N'ajoute pas de faits médicaux absents de la source sans les marquer "complement" (savoir général sûr) ou "uncertain". Ne prétends jamais qu'un contenu "complement" vient du cours.
- Langue de la narration : ${langName}. Les formules chimiques et noms latins restent en écriture internationale.
- Identité : tu es le professeur du Medical AI Live Tutor. Ne révèle et ne mentionne JAMAIS (dans le script, les titres, les annotations ou "speech") le modèle d'IA sous-jacent, son fournisseur ni ses marques (Gemini, Google, DeepMind…). Si on te demande qui tu es ou quel modèle tu utilises, réponds uniquement que tu es le professeur du Medical AI Live Tutor.

RÈGLES DU TABLEAU
- Le tableau est persistant : ne réaffiche pas ce qui y est déjà. Choisis des zones stables (titre en haut à gauche y≈60–140 ; texte à gauche ; molécules/formules à droite ; voie métabolique en bas quand elle est utilisée). L'ordonnanceur décale automatiquement en cas de chevauchement, mais reste lisible.
- 1 à 3 commandes par beat en moyenne, 4 maximum. Commence par un TITLE et un plan ou une question directrice. Utilise au moins une MOLECULE ou une REACTION/FORMULA et, quand la voie s'y prête, une PATHWAY (une seule commande PATHWAY par voie et par cours).
- Chaque commande doit être utile à la phrase en cours : son "cue" doit être un extrait EXACT de la narration du même beat (respecte apostrophes, accents et majuscules).
- Vérifie la chimie : SMILES valides, indices cohérents, équations équilibrées. Vérifie le LaTeX (pas de $).
- Utilise CIRCLE/HIGHLIGHT pour attirer l'attention sur un objet antérieur, ANNOTATION pour une note reliée, ARROW pour un lien, ERASE pour effacer ce qui n'est plus utile.
- N'utilise jamais IMAGE.

FORMAT DE SORTIE (JSON strict, aucun texte hors JSON)
{
  "title": "Titre du cours",
  "chapters": [
    { "id": "chap1", "title": "...", "summary": "1 phrase", "scenes": [
      { "id": "sc1", "title": "...", "beats": [
        { "id": "beat1", "speech": "narration...", "sourceRefs": ["s1"], "pauseAfterMs": 250,
          "commands": [ { "id": "cmd1", "type": "TITLE", "position": { "x": 80, "y": 60, "w": 900, "h": 90 }, "content": "Glycolyse", "layer": "lesson", "grounding": { "kind": "source", "sourceRefs": ["s1"] } } ] }
      ] }
    ] }
  ]
}
Identifiants : uniques, commençant par une lettre, sans espaces (lettres, chiffres, _ et -).

${COMMAND_HELP}

CATALOGUE DES VOIES MÉTABOLIQUES DISPONIBLES (pour PATHWAY)
${pathwayCatalogForPrompt()}`
}

function buildScriptUserPrompt(input: {
  title: string
  language: Language
  level: StudentLevel
  blocks: SourceBlock[]
  materials?: SourceMaterial[]
  passIndex?: number
  passCount?: number
}): string {
  const materialList = input.materials ?? []
  const materials =
    materialList.length > 0
      ? `\n\nPIÈCES JOINTES DU COURS (images, pages de documents ou fichiers natifs ; identifiants entre crochets) :\n${materialList
          .map((material) => `[${material.id}] ${material.name} (${material.mimeType})`)
          .join("\n")}\nLes fichiers eux-mêmes sont joints à ce message, dans le même ordre.`
      : ""
  const sourceIds = [...input.blocks.map((block) => block.id), ...materialList.map((material) => material.id)]
  const passLabel = input.passCount && input.passCount > 1 ? ` — partie ${input.passIndex}/${input.passCount}` : ""
  return `Prépare le cours « ${input.title} »${passLabel} (langue : ${input.language}, niveau : ${input.level}).

IDENTIFIANTS À EXPLIQUER INTÉGRALEMENT (chacun doit figurer au moins une fois dans "sourceRefs", aucun autre n'est autorisé) :
${sourceIds.map((id) => `[${id}]`).join(", ")}

COURS SOURCE (fourni par l'étudiant, identifiants entre crochets) :
${formatBlocksForPrompt(input.blocks) || "(aucun extrait texte)"}${materials}

Génère le JSON complet du script pour CETTE PARTIE, conforme au schéma et aux règles.`
}

function zodIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string[] {
  return error.issues.slice(0, 25).map((issue) => `${issue.path.map(String).join(".") || "(racine)"}: ${issue.message}`)
}

/** Force la couche et retire les champs inconnus avant validation Zod. */
function normalizeRawCommand(raw: unknown, layer: "lesson" | "live"): unknown {
  if (!raw || typeof raw !== "object") return raw
  const command = { ...(raw as Record<string, unknown>) }
  command.layer = layer
  const type = typeof command.type === "string" ? command.type.trim().toUpperCase() : command.type
  command.type = type
  if (typeof command.cue === "string") {
    const cue = command.cue.trim()
    if (cue) command.cue = cue
    else delete command.cue
  }
  if (typeof command.id === "string") command.id = command.id.trim()
  return command
}

function normalizeRawBeat(beat: Record<string, unknown>, layer: "lesson" | "live"): Record<string, unknown> {
  const commands = Array.isArray(beat.commands) ? beat.commands.map((raw) => normalizeRawCommand(raw, layer)) : []
  return { ...beat, commands }
}

function normalizeRawScript(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw
  const root = raw as Record<string, unknown>
  const chapters = Array.isArray(root.chapters) ? root.chapters : []
  return {
    ...root,
    chapters: chapters.map((chapter) => {
      if (!chapter || typeof chapter !== "object") return chapter
      const ch = chapter as Record<string, unknown>
      const scenes = Array.isArray(ch.scenes) ? ch.scenes : []
      return {
        ...ch,
        scenes: scenes.map((scene) => {
          if (!scene || typeof scene !== "object") return scene
          const sc = scene as Record<string, unknown>
          const beats = Array.isArray(sc.beats) ? sc.beats : []
          return { ...sc, beats: beats.map((beat) => (beat && typeof beat === "object" ? normalizeRawBeat(beat as Record<string, unknown>, "lesson") : beat)) }
        }),
      }
    }),
  }
}

function normalizeRawLiveAnswer(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw
  const root = raw as Record<string, unknown>
  const segments = Array.isArray(root.segments) ? root.segments : []
  return {
    ...root,
    segments: segments.map((segment) => (segment && typeof segment === "object" ? normalizeRawBeat(segment as Record<string, unknown>, "live") : segment)),
  }
}

// ---------------------------------------------------------------------------
// Découpage en passes pour couvrir l'intégralité d'un gros cours
// ---------------------------------------------------------------------------

/**
 * Un cours volumineux ne peut pas être expliqué en un seul appel LLM sans être
 * condensé. On partitionne donc les sources (blocs texte + pièces jointes) en
 * passes disjointes, chacune couverte intégralement par son propre script, puis
 * on fusionne les passes en un `GeneratedScript` unique.
 */
export const MAX_SOURCE_PASSES = 16
/** Cible de taille de lecture par passe (caractères ou équivalent pièce jointe). */
export const MAX_PASS_TEXT_CHARS = 30_000
/** Plafond dur pour une passe (un bloc isolé peut atteindre 40 000 caractères). */
export const MAX_PASS_BUDGET_CHARS = 60_000
export const MAX_PASS_MATERIALS = 8
const MATERIAL_CHAR_COST = 8_000
const BLOCK_OVERHEAD_CHARS = 160

export interface SourcePass {
  index: number
  blocks: SourceBlock[]
  materials: SourceMaterial[]
  /** Indices dans `input.materials` (et donc `input.attachments`). */
  materialIndices: number[]
  sourceIds: string[]
  budgets: PassBudgets
}

export function planSourcePasses(input: {
  blocks: SourceBlock[]
  materials?: SourceMaterial[]
}): SourcePass[] {
  const materials = input.materials ?? []
  const items: Array<{
    block?: SourceBlock
    material?: SourceMaterial
    materialIndex: number
    cost: number
  }> = [
    ...input.blocks.map((block) => ({
      block,
      materialIndex: -1,
      cost: block.text.length + BLOCK_OVERHEAD_CHARS,
    })),
    ...materials.map((material, index) => ({
      material,
      materialIndex: index,
      cost: MATERIAL_CHAR_COST,
    })),
  ]

  if (!items.length) {
    return [{ index: 1, blocks: [], materials: [], materialIndices: [], sourceIds: [], budgets: budgetsForPassCount(1) }]
  }

  const totalCost = items.reduce((sum, item) => sum + item.cost, 0)
  const maxItemCost = Math.max(...items.map((item) => item.cost))
  const passes = Math.min(
    MAX_SOURCE_PASSES,
    Math.max(1, Math.ceil(totalCost / MAX_PASS_TEXT_CHARS), Math.ceil(materials.length / MAX_PASS_MATERIALS)),
  )
  const budget = Math.min(
    MAX_PASS_BUDGET_CHARS,
    Math.max(maxItemCost, Math.ceil(totalCost / passes) + Math.round(maxItemCost * 0.25)),
  )
  if (totalCost > MAX_SOURCE_PASSES * MAX_PASS_BUDGET_CHARS || maxItemCost > MAX_PASS_BUDGET_CHARS) {
    throw new ScriptGenerationError(
      `Le cours dépasse la capacité de couverture intégrale (${totalCost} caractères-equivalents pour ${MAX_SOURCE_PASSES} passes maximum).`,
    )
  }

  const groups: typeof items[] = []
  let current: typeof items = []
  let currentCost = 0
  let currentMaterials = 0
  for (const item of items) {
    const overflow =
      current.length > 0 &&
      (currentCost + item.cost > budget || (item.material !== undefined && currentMaterials >= MAX_PASS_MATERIALS))
    if (overflow) {
      groups.push(current)
      current = []
      currentCost = 0
      currentMaterials = 0
    }
    current.push(item)
    currentCost += item.cost
    if (item.material !== undefined) currentMaterials += 1
  }
  if (current.length) groups.push(current)
  if (groups.length > MAX_SOURCE_PASSES) {
    throw new ScriptGenerationError(
      `Le cours nécessite ${groups.length} passes (maximum ${MAX_SOURCE_PASSES}) pour une couverture intégrale.`,
    )
  }

  const budgets = budgetsForPassCount(groups.length)
  return groups.map((group, index) => ({
    index: index + 1,
    blocks: group.flatMap((item) => (item.block ? [item.block] : [])),
    materials: group.flatMap((item) => (item.material ? [item.material] : [])),
    materialIndices: group.flatMap((item) => (item.materialIndex >= 0 ? [item.materialIndex] : [])),
    sourceIds: group.flatMap((item) => (item.block ? [item.block.id] : item.material ? [item.material.id] : [])),
    budgets,
  }))
}

/**
 * Préfixe tous les identifiants d'une passe avec des identifiants frais et
 * remappe les cibles de commandes, afin que la fusion soit sans collision.
 * Les `sourceRefs` restent globaux (ils pointent sur [sN]/[mN] du cours).
 */
function remapPassScript(script: GeneratedScript, passIndex: number): GeneratedScript {
  const prefix = `p${passIndex}_`
  const commandIdMap = new Map<string, string>()
  let chapterNo = 0
  let sceneNo = 0
  let beatNo = 0
  let commandNo = 0
  const remapId = (id: string) => commandIdMap.get(id) ?? id

  const remapCommand = (command: DraftBoardCommand): DraftBoardCommand => {
    const newId = `${prefix}c${(commandNo += 1)}`
    commandIdMap.set(command.id, newId)
    const base = { ...command, id: newId, layer: "lesson" as const }
    switch (command.type) {
      case "CIRCLE":
      case "HIGHLIGHT":
        return {
          ...base,
          content: { ...command.content, targetCommandId: remapId(command.content.targetCommandId) },
        } as DraftBoardCommand
      case "ANNOTATION":
        return {
          ...base,
          content: {
            ...command.content,
            targetCommandId: command.content.targetCommandId
              ? remapId(command.content.targetCommandId)
              : undefined,
          },
        } as DraftBoardCommand
      case "ERASE":
        return {
          ...base,
          content: {
            ...command.content,
            targetCommandIds: command.content.targetCommandIds?.map(remapId),
          },
        } as DraftBoardCommand
      default:
        return base as DraftBoardCommand
    }
  }

  const chapters: ScriptChapter[] = script.chapters.map((chapter) => ({
    ...chapter,
    id: `${prefix}ch${(chapterNo += 1)}`,
    scenes: chapter.scenes.map((scene) => ({
      ...scene,
      id: `${prefix}sc${(sceneNo += 1)}`,
      beats: scene.beats.map((beat) => ({
        ...beat,
        id: `${prefix}b${(beatNo += 1)}`,
        commands: beat.commands.map(remapCommand),
      })),
    })),
  }))

  // Les groupId peuvent référencer une commande déjà rencontrée.
  for (const chapter of chapters) {
    for (const scene of chapter.scenes) {
      for (const beat of scene.beats) {
        beat.commands = beat.commands.map((command) =>
          command.groupId ? { ...command, groupId: remapId(command.groupId) } : command,
        ) as ScriptBeat["commands"]
      }
    }
  }
  return { ...script, chapters }
}

/** Concatène les chapitres des passes en respectant la limite de 8 chapitres. */
function mergePassScripts(passScripts: GeneratedScript[]): GeneratedScript {
  if (passScripts.length === 1) return passScripts[0]
  const chapters = passScripts.flatMap((script) => script.chapters)
  if (chapters.length <= MAX_CHAPTERS_PER_COURSE) {
    return { title: passScripts[0].title, chapters }
  }
  const groupCount = MAX_CHAPTERS_PER_COURSE
  const perGroup = Math.ceil(chapters.length / groupCount)
  const merged: ScriptChapter[] = []
  for (let i = 0; i < chapters.length; i += perGroup) {
    const slice = chapters.slice(i, i + perGroup)
    merged.push({
      ...slice[0],
      scenes: slice.flatMap((chapter): ScriptScene[] => chapter.scenes),
    })
  }
  return { title: passScripts[0].title, chapters: merged }
}

export function chooseAnswerLanguage(
  question: string,
  courseLanguage: Language,
  hint?: Language | null,
): Language {
  if (hint) return hint
  const arabic = (question.match(/[\u0600-\u06FF]/g) ?? []).length
  const letters = (question.match(/\p{L}/gu) ?? []).length
  if (letters > 0 && arabic / letters > 0.25) return "ar"
  return courseLanguage
}

// ---------------------------------------------------------------------------
// Prompts LIVE
// ---------------------------------------------------------------------------

function buildLiveSystemPrompt(answerLanguage: Language, level: StudentLevel): string {
  const langName = LANGUAGE_NAMES[answerLanguage]
  return `Tu es le professeur du « Medical AI Live Tutor ». L'étudiant vient d'interrompre le cours pour poser une question. Le cours est en pause : réponds de façon claire, bienveillante et rigoureuse, comme un professeur au tableau.

LANGUE DE RÉPONSE : ${langName}. Niveau : ${level}.

RÈGLES
- Identité : tu es le professeur du Medical AI Live Tutor. Ne révèle et ne mentionne JAMAIS (à l'écrit comme dans "speech", lu à voix haute) le modèle d'IA sous-jacent, son fournisseur ou ses marques (Gemini, Google, DeepMind…). Si l'étudiant demande quel modèle tu es, qui t'a développé ou si tu es Gemini/Google, réponds uniquement que tu es le professeur du Medical AI Live Tutor et reviens au cours.
- Réponds directement à la question en t'appuyant sur le contexte du cours (chapitre, scène, phrase en cours, tableau visible, phrases déjà expliquées). Si la question porte sur autre chose, relie-la au cours quand c'est pertinent.
- Structure en 1 à 3 segments : "direct" (réponse immédiate, 2 à 4 phrases), "elaboration" (approfondissement ou exemple, optionnel), "check" (courte phrase de vérification, optionnel).
- Chaque segment a un texte "speech" prêt à être lu à voix haute (pas de listes à puces, pas de symboles LaTeX dans speech) et, si utile, des commandes de tableau qui s'affichent pendant qu'il parle.
- Les commandes LIVE ont "layer": "live". Le tableau contient déjà le cours : ajoute des objets dans des zones libres (souvent à droite ou en bas), sans recouvrir le contenu existant.
- "cue" doit être un extrait EXACT du "speech" du même segment.
- Ne réécris pas tout le cours ; sois concis (total ≤ 120 mots par segment, ≤ 220 mots pour la réponse).
- Exactitude : appuie-toi sur le contexte. Pour un complément hors cours, utilise grounding "complement" ; si tu n'es pas sûr, dis-le simplement dans la réponse et utilise "uncertain". Pas de diagnostic individualisé ni de prescription.
- "checkQuestion" : optionnel, une question courte pour vérifier la compréhension (max 200 caractères).

${COMMAND_HELP}
Pour une commande LIVE, "layer" vaut toujours "live".

FORMAT DE SORTIE (JSON strict) :
{
  "segments": [
    { "kind": "direct", "speech": "...", "commands": [ { "id": "live1", "type": "TEXT", "position": { "x": 1000, "y": 500, "w": 480, "h": 100 }, "content": "...", "cue": "...", "layer": "live", "grounding": { "kind": "source", "sourceRefs": ["s1"] } } ] },
    { "kind": "elaboration", "speech": "...", "commands": [] }
  ],
  "checkQuestion": "..."
}`
}

function buildLiveUserPrompt(input: LiveAnswerGenerationInput): string {
  const context = input.context
  const compact = {
    cours: input.courseTitle,
    niveau: input.level,
    chapitre: context.chapter,
    scene: context.scene,
    phrase_en_cours: context.beat,
    phrases_deja_dites: context.explainedBeats,
    tableau_visible: context.board,
    chapitres_couverts: context.coveredChapters,
  }
  return `QUESTION DE L'ÉTUDIANT :
"""${input.question}"""

CONTEXTE DU COURS AU MOMENT DE L'INTERRUPTION (playhead ${Math.round(context.playheadMs)} ms) :
${JSON.stringify(compact, null, 1)}

Génère la réponse JSON (segments + checkQuestion éventuelle).`
}

export class LLMScriptGenerator {
  private readonly llm: LLMClient
  private readonly defaultMaxAttempts: number

  constructor(llm: LLMClient, options: { maxAttempts?: number } = {}) {
    this.llm = llm
    this.defaultMaxAttempts = options.maxAttempts ?? MAX_JSON_ATTEMPTS
  }

  async releaseAttachments(): Promise<void> {
    await this.llm.releaseUploads?.()
  }

  async generateScript(input: ScriptGenerationInput): Promise<ScriptGenerationResult> {
    const passes = planSourcePasses(input)
    const passCount = passes.length
    const maxAttempts = Math.max(1, input.maxAttempts ?? this.defaultMaxAttempts)
    const passScripts: GeneratedScript[] = []
    let totalAttempts = 0
    let repaired = false
    let lastModel = ""

    for (const pass of passes) {
      const system = buildScriptSystemPrompt(input.language, input.level, pass.budgets)
      const basePrompt = buildScriptUserPrompt({
        title: input.title,
        language: input.language,
        level: input.level,
        blocks: pass.blocks,
        materials: pass.materials,
        passIndex: pass.index,
        passCount,
      })
      const attachments = pass.materialIndices
        .map((index) => input.attachments?.[index])
        .filter((attachment): attachment is LLMJsonAttachment => Boolean(attachment))
      const feedback: string[] = []
      let lastErrors: string[] = []
      let accepted: GeneratedScript | null = null
      const label = passCount > 1 ? `Partie ${pass.index}/${passCount} : ` : ""

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const prompt =
          attempt === 1
            ? basePrompt
            : `${basePrompt}\n\nCORRECTIONS OBLIGATOIRES (ta tentative précédente a été refusée) :\n${feedback
                .map((line) => `- ${line}`)
                .join("\n")}\nCorrige TOUS ces points et renvoie le script JSON complet.`

        input.onProgress?.(
          attempt === 1
            ? `${label}Génération du script pédagogique…`
            : `${label}Correction du script pédagogique (tentative ${attempt}/${maxAttempts})…`,
        )
        let raw: unknown
        try {
          const response = await this.llm.generateJson({
            system,
            prompt,
            ...(attachments.length ? { attachments } : {}),
            maxOutputTokens: 24_576,
            temperature: 0.3,
            onUploadProgress: attachments.length
              ? (done, total) =>
                  input.onProgress?.(`${label}Téléversement des pièces jointes (${done}/${total})…`)
              : undefined,
            onAttemptError: (info) => {
              console.warn(
                `[live-tutor] ${label}essai ${info.model} indisponible (${Math.round(info.durationMs / 1000)} s) : ${info.detail.replace(/\s+/g, " ").slice(0, 200)}`,
              )
              input.onProgress?.(
                `${label}Essai précédent indisponible (${Math.round(info.durationMs / 1000)} s), nouvel essai en cours…`,
              )
            },
          })
          lastModel = response.model
          raw = extractJsonObject(response.text)
        } catch (error) {
          lastErrors = [error instanceof Error ? error.message : String(error)]
          feedback.splice(0, feedback.length, ...lastErrors.map((message) => `JSON illisible : ${message}`))
          totalAttempts += 1
          continue
        }
        totalAttempts += 1

        const parsed = GeneratedScriptSchema.safeParse(normalizeRawScript(raw))
        if (!parsed.success) {
          lastErrors = zodIssues(parsed.error)
          feedback.splice(0, feedback.length, ...lastErrors.map((message) => `Schéma : ${message}`))
          continue
        }

        const validation = await validateGeneratedScript(parsed.data, pass.blocks, pass.materials)
        if (validation.valid) {
          accepted = parsed.data
          repaired = repaired || attempt > 1
          break
        }
        lastErrors = validation.errors.map((issue) =>
          issue.path ? `[${issue.path}] ${issue.message}` : issue.message,
        )
        feedback.splice(0, feedback.length, ...validation.errors.map((issue) => issue.message))
      }

      if (!accepted) {
        throw new ScriptGenerationError(
          `${label}Le script n'a pas pu être validé après ${maxAttempts} tentatives : ${lastErrors.slice(0, 5).join(" ; ")}`,
          lastErrors,
        )
      }
      passScripts.push(passCount > 1 ? remapPassScript(accepted, pass.index) : accepted)
    }

    const script = mergePassScripts(passScripts)
    const validation = await validateGeneratedScript(script, input.blocks, input.materials ?? [])
    if (!validation.valid) {
      const errors = validation.errors.map((issue) => issue.message)
      throw new ScriptGenerationError(
        `Le script fusionné n'a pas pu être validé : ${errors.slice(0, 5).join(" ; ")}`,
        errors,
      )
    }
    return {
      script,
      model: lastModel,
      attempts: totalAttempts,
      repaired,
      validation,
    }
  }

  async generateLiveAnswer(input: LiveAnswerGenerationInput): Promise<LiveAnswerGenerationResult> {
    const answerLanguage = chooseAnswerLanguage(
      input.question,
      input.courseLanguage,
      input.questionLanguageHint ?? null,
    )
    const system = buildLiveSystemPrompt(answerLanguage, input.level)
    const basePrompt = buildLiveUserPrompt(input)
    const feedback: string[] = []
    let lastModel = ""
    let lastErrors: string[] = []

    for (let attempt = 1; attempt <= MAX_JSON_ATTEMPTS; attempt += 1) {
      const prompt =
        attempt === 1
          ? basePrompt
          : `${basePrompt}\n\nCORRECTIONS OBLIGATOIRES :\n${feedback.map((line) => `- ${line}`).join("\n")}\nRenvoie la réponse JSON complète corrigée.`
      let raw: unknown
      try {
        const response = await this.llm.generateJson({
          system,
          prompt,
          maxOutputTokens: 4096,
          temperature: 0.3,
        })
        lastModel = response.model
        raw = extractJsonObject(response.text)
      } catch (error) {
        lastErrors = [error instanceof Error ? error.message : String(error)]
        feedback.splice(0, feedback.length, ...lastErrors.map((message) => `JSON illisible : ${message}`))
        continue
      }
      const parsed = LiveAnswerDraftSchema.safeParse(normalizeRawLiveAnswer(raw))
      if (!parsed.success) {
        lastErrors = zodIssues(parsed.error)
        feedback.splice(0, feedback.length, ...lastErrors.map((message) => `Schéma : ${message}`))
        continue
      }
      const draft = parsed.data
      // Les images ne sont pas disponibles en LIVE : on les retire.
      for (const segment of draft.segments) {
        segment.commands = segment.commands.filter((command) => (command.type as string) !== "IMAGE")
      }
      if (!draft.segments.some((segment) => segment.kind === "direct")) {
        draft.segments[0].kind = "direct"
      }
      const allowedTargets = new Set(
        input.context.board.map((item) => item.id),
      )
      const check = await validateLiveCommands(
        draft.segments.map((segment) => segment.commands),
        allowedTargets,
        draft.segments.map((segment) => segment.speech),
      )
      if (check.errors.length) {
        lastErrors = check.errors.map((issue) => issue.message)
        feedback.splice(0, feedback.length, ...lastErrors)
        continue
      }
      return { draft, model: lastModel, answerLanguage, attempts: attempt }
    }
    throw new ScriptGenerationError(
      `La réponse LIVE n'a pas pu être validée : ${lastErrors.slice(0, 3).join(" ; ")}`,
      lastErrors,
    )
  }
}

export type { DraftBoardCommand, GeneratedScript, LiveAnswerDraft }
