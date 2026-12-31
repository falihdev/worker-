import type {
  DraftBoardCommand,
  GeneratedScript,
  PathwayId,
  SourceBlock,
  SourceMaterial,
} from "../contracts"
import { validateFormula } from "../formula"
import { getPathway } from "../pathways"
import { renderMoleculeSvg } from "./molecular-renderer"

/**
 * Validation scientifique et structurelle déterministe.
 *
 * Elle garantit ce qui est vérifiable mécaniquement : références sources,
 * unicité des identifiants, cibles existantes, rendu KaTeX, validité RDKit des
 * SMILES, indices ELK, bornes du tableau. Elle ne prouve pas la vérité médicale
 * d'une affirmation : celle-ci reste ancrée dans le cours source et signalée
 * comme contenu source, complément ou incertain.
 */

export const MIN_SPEECH_CHARS = 8
export const MAX_CHAPTERS_PER_COURSE = 8
export const MAX_BEATS_PER_COURSE = 180
export const MAX_SPEECH_CHARS_PER_COURSE = 64_000
export const MAX_COMMANDS_PER_COURSE = 720

export interface ValidationIssue {
  code: string
  message: string
  path?: string
}

export interface ScriptValidationResult {
  valid: boolean
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  /** Fraction des identifiants source réellement expliqués (couverture intégrale). */
  sourceCoverage: number
  /** Identifiants source jamais cités dans le script. */
  uncoveredSourceIds: string[]
  stats: { chapters: number; scenes: number; beats: number; commands: number; speechChars: number }
}

/** Retire accents, ponctuation et casse pour comparer des cues parlés. */
export function normalizeForCue(text: string): { normalized: string; map: number[] } {
  let normalized = ""
  const map: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    const decomposed = char.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    const lowered = decomposed.toLowerCase()
    for (const out of lowered) {
      if (/[a-z0-9\u0600-\u06ff]/.test(out)) {
        normalized += out
        map.push(i)
      } else if (out === " " || out === "-" || out === "'") {
        // Les espaces/tirets sont normalisés en une seule espace.
        if (normalized.length && normalized[normalized.length - 1] !== " ") {
          normalized += " "
          map.push(i)
        }
      }
    }
  }
  return { normalized: normalized.trim(), map }
}

/**
 * Retrouve la position (dans le texte original) du début d'un cue parlé,
 * éventuellement à partir de `fromIndex` pour résoudre plusieurs cues en
 * séquence. Tolère casse, accents, ponctuation et espaces multiples.
 * Retourne -1 si le cue est introuvable.
 */
export function findCueIndex(speech: string, cue: string, fromIndex = 0): number {
  const haystack = normalizeForCue(speech)
  const needle = normalizeForCue(cue).normalized
  if (!needle) return -1
  let startNormalized = 0
  if (fromIndex > 0) {
    while (startNormalized < haystack.map.length && (haystack.map[startNormalized] ?? 0) < fromIndex) {
      startNormalized += 1
    }
  }
  const position = haystack.normalized.indexOf(needle, startNormalized)
  if (position < 0) return -1
  const originalIndex = haystack.map[position]
  return originalIndex ?? -1
}

/** Recule à la frontière du mot qui précède la position trouvée. */
function wordStart(speech: string, index: number): number {
  let start = index
  while (start > 0 && /[\p{L}\p{N}]/u.test(speech[start - 1])) start -= 1
  return start
}

/**
 * Résout les cues dans l'ordre où ils apparaissent dans la narration,
 * indépendamment de l'ordre des commandes dans le beat :
 * - un mot répété (« glucose », « ATP »…) est résolu à ses occurrences
 *   successives, jamais deux fois au même endroit ;
 * - des commandes qui partagent un cue identique sans occurrence
 *   supplémentaire s'affichent simultanément ;
 * - un cue absent est signalé par -1, une commande sans cue par 0.
 */
export function resolveSpeechCues(speech: string, cues: Array<string | undefined>): number[] {
  const { normalized, map } = normalizeForCue(speech)
  const resolved = new Array<number>(cues.length).fill(-1)
  const pendingByKey = new Map<string, number[]>()
  let hasCue = false

  for (const [commandIndex, rawCue] of cues.entries()) {
    const key = normalizeForCue(rawCue ?? "").normalized
    if (!key) {
      resolved[commandIndex] = 0
      continue
    }
    hasCue = true
    const pending = pendingByKey.get(key) ?? []
    pending.push(commandIndex)
    pendingByKey.set(key, pending)
  }
  if (!hasCue) return resolved

  const occurrences: Array<{ key: string; normPos: number; commandOrder: number }> = []
  for (const [key, pending] of pendingByKey) {
    let from = 0
    while (from + key.length <= normalized.length) {
      const position = normalized.indexOf(key, from)
      if (position < 0) break
      occurrences.push({ key, normPos: position, commandOrder: pending[0] ?? 0 })
      from = position + key.length
    }
  }
  occurrences.sort((a, b) => a.normPos - b.normPos || a.commandOrder - b.commandOrder)

  const lastIndexByKey = new Map<string, number>()
  for (const occurrence of occurrences) {
    const pending = pendingByKey.get(occurrence.key)
    const commandIndex = pending?.shift()
    if (commandIndex === undefined) continue
    const originalIndex = map[occurrence.normPos]
    if (originalIndex === undefined) continue
    const index = wordStart(speech, originalIndex)
    resolved[commandIndex] = index
    lastIndexByKey.set(occurrence.key, index)
  }
  for (const [key, pending] of pendingByKey) {
    const shared = lastIndexByKey.get(key)
    if (shared === undefined) continue
    for (const commandIndex of pending) resolved[commandIndex] = shared
  }
  return resolved
}

function validateTarget(
  command: DraftBoardCommand,
  earlier: Map<string, DraftBoardCommand>,
  errors: ValidationIssue[],
  beatId: string,
): void {
  const push = (message: string) => errors.push({ code: "invalid_target", message, path: beatId })

  if (command.type === "CIRCLE" || command.type === "HIGHLIGHT") {
    const target = earlier.get(command.content.targetCommandId)
    if (!target) {
      push(`${command.type} ${command.id}: cible « ${command.content.targetCommandId} » introuvable ou postérieure.`)
      return
    }
    if (target.type === "ERASE" || target.type === "ARROW" || target.type === "HIGHLIGHT" || target.type === "CIRCLE") {
      push(`${command.type} ${command.id}: la cible ${target.id} (${target.type}) ne peut pas être entourée ou surlignée.`)
    }
    if (target.type === "IMAGE" && command.type === "HIGHLIGHT") {
      // Autorisé mais rare : pas d'erreur.
    }
    return
  }

  if (command.type === "ANNOTATION" && command.content.targetCommandId) {
    if (!earlier.has(command.content.targetCommandId)) {
      push(`ANNOTATION ${command.id}: cible « ${command.content.targetCommandId} » introuvable ou postérieure.`)
    }
    return
  }

  if (command.type === "ERASE") {
    const targets = command.content.targetCommandIds
    if (targets?.length) {
      for (const targetId of targets) {
        if (targetId === command.id) push(`ERASE ${command.id}: ne peut pas se cibler lui-même.`)
        else if (!earlier.has(targetId)) {
          push(`ERASE ${command.id}: cible « ${targetId} » introuvable ou postérieure.`)
        }
      }
    } else if (!command.content.scope) {
      push(`ERASE ${command.id}: exige targetCommandIds ou scope.`)
    }
  }
}

function validateGeometry(command: DraftBoardCommand, errors: ValidationIssue[], beatId: string): void {
  if (command.type === "ARROW") {
    const { from, to } = command.content
    if (Math.hypot(to.x - from.x, to.y - from.y) < 24) {
      errors.push({ code: "degenerate_arrow", message: `ARROW ${command.id}: flèche trop courte.`, path: beatId })
    }
  }
}

/**
 * Valide un script généré. Les contrôles RDKit sont asynchrones (WASM) et
 * exécutés une seule fois par molécule.
 */
export async function validateGeneratedScript(
  script: GeneratedScript,
  blocks: SourceBlock[],
  materials: SourceMaterial[] = [],
): Promise<ScriptValidationResult> {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const validSourceIds = new Set<string>([
    ...blocks.map((block) => block.id),
    ...materials.map((material) => material.id),
  ])

  const chapterIds = new Set<string>()
  const sceneIds = new Set<string>()
  const beatIds = new Set<string>()
  const commandIds = new Set<string>()
  const earlierCommands = new Map<string, DraftBoardCommand>()
  let speechChars = 0
  let commandCount = 0
  const coveredSourceIds = new Set<string>()
  let beatCount = 0

  if (script.chapters.length > MAX_CHAPTERS_PER_COURSE) {
    errors.push({ code: "too_many_chapters", message: `Le script dépasse ${MAX_CHAPTERS_PER_COURSE} chapitres.` })
  }

  for (const chapter of script.chapters) {
    if (chapterIds.has(chapter.id)) {
      errors.push({ code: "duplicate_id", message: `Chapitre dupliqué : ${chapter.id}`, path: chapter.id })
    }
    chapterIds.add(chapter.id)
    for (const scene of chapter.scenes) {
      if (sceneIds.has(scene.id)) {
        errors.push({ code: "duplicate_id", message: `Scène dupliquée : ${scene.id}`, path: scene.id })
      }
      sceneIds.add(scene.id)
      for (const beat of scene.beats) {
        beatCount += 1
        if (beatIds.has(beat.id)) {
          errors.push({ code: "duplicate_id", message: `Beat dupliqué : ${beat.id}`, path: beat.id })
        }
        beatIds.add(beat.id)
        speechChars += beat.speech.length
        if (beat.speech.trim().length < MIN_SPEECH_CHARS) {
          errors.push({ code: "speech_too_short", message: `Beat ${beat.id}: narration trop courte.`, path: beat.id })
        }
        if (/<[^>]+>|https?:\/\//i.test(beat.speech)) {
          warnings.push({ code: "speech_markup", message: `Beat ${beat.id}: la narration contient du balisage ou une URL (retiré avant SSML).`, path: beat.id })
        }
        const validRefs = beat.sourceRefs.filter((ref) => validSourceIds.has(ref))
        const invalidRefs = beat.sourceRefs.filter((ref) => !validSourceIds.has(ref))
        if (invalidRefs.length) {
          errors.push({
            code: "unknown_source_ref",
            message: `Beat ${beat.id}: références source inconnues ${invalidRefs.join(", ")}. Utilise uniquement les identifiants fournis.`,
            path: beat.id,
          })
        }
        if (!validRefs.length) {
          errors.push({
            code: "missing_source_ref",
            message: `Beat ${beat.id}: au moins un extrait source valide est obligatoire.`,
            path: beat.id,
          })
        }
        for (const ref of validRefs) coveredSourceIds.add(ref)

        // Résolution séquentielle des cues : chaque commande est calée sur
        // l'occurrence du mot qui correspond à son tour dans la narration.
        const cueIndices = resolveSpeechCues(
          beat.speech,
          beat.commands.map((command) => command.cue),
        )
        const cueIndexById = new Map<string, number>()
        for (const [commandIndex, command] of beat.commands.entries()) {
          cueIndexById.set(command.id, cueIndices[commandIndex] ?? 0)
        }

        for (const command of beat.commands) {
          commandCount += 1
          if (commandIds.has(command.id)) {
            errors.push({ code: "duplicate_id", message: `Commande dupliquée : ${command.id}`, path: beat.id })
          }
          if ((command.layer ?? "lesson") !== "lesson") {
            errors.push({ code: "invalid_layer", message: `Commande ${command.id}: la couche doit être « lesson » dans un cours.`, path: beat.id })
          }
          validateTarget(command, earlierCommands, errors, beat.id)
          validateGeometry(command, errors, beat.id)

          const cueIndex = cueIndexById.get(command.id) ?? 0
          if (command.cue && cueIndex < 0) {
            errors.push({
              code: "cue_not_found",
              message: `Commande ${command.id}: le cue « ${command.cue} » n'apparaît pas à son tour dans la narration du beat ${beat.id}. Copie un extrait exact et ordonné du texte parlé, ou supprime le cue.`,
              path: beat.id,
            })
          }
          // Une commande qui dépend d'une cible (CIRCLE, HIGHLIGHT, ANNOTATION,
          // ERASE) ne peut pas être déclenchée avant sa cible : sinon la
          // compilation décalerait son bookmark et la voix ne serait plus
          // parallèle au tableau.
          const targetIds: string[] =
            command.type === "CIRCLE" || command.type === "HIGHLIGHT"
              ? [command.content.targetCommandId]
              : command.type === "ANNOTATION"
                ? command.content.targetCommandId
                  ? [command.content.targetCommandId]
                  : []
                : command.type === "ERASE"
                  ? command.content.targetCommandIds ?? []
                  : []
          for (const targetId of targetIds) {
            const targetCue = cueIndexById.get(targetId)
            if (targetCue !== undefined && targetCue > cueIndex) {
              errors.push({
                code: "cue_before_target",
                message: `Commande ${command.id}: son cue précède celui de la cible « ${targetId} ». Place le cue de la cible avant, ou inversement.`,
                path: beat.id,
              })
            }
          }

          if (command.grounding) {
            for (const ref of command.grounding.sourceRefs) {
              if (!validSourceIds.has(ref)) {
                errors.push({ code: "unknown_source_ref", message: `Commande ${command.id}: référence source inconnue ${ref}.`, path: beat.id })
              }
            }
            if (command.grounding.kind === "source" && !command.grounding.sourceRefs.length && !beat.sourceRefs.some((ref) => validSourceIds.has(ref))) {
              errors.push({ code: "missing_source_ref", message: `Commande ${command.id}: grounding « source » sans extrait source.`, path: beat.id })
            }
          }

          if (command.type === "FORMULA" || command.type === "REACTION") {
            if (/\$\$|^\$|\$$/.test(command.content.trim())) {
              errors.push({
                code: "formula_delimiters",
                message: `${command.type} ${command.id}: fournir le LaTeX sans délimiteurs $ ni $$.`,
                path: beat.id,
              })
            }
            const check = validateFormula(command.content)
            if (!check.valid) {
              errors.push({
                code: "invalid_formula",
                message: `${command.type} ${command.id}: LaTeX invalide (${check.error ?? "erreur KaTeX"}).`,
                path: beat.id,
              })
            }
            if (command.type === "REACTION" && !/\\ce\s*\{/.test(command.content)) {
              warnings.push({
                code: "reaction_without_mhchem",
                message: `REACTION ${command.id}: utiliser \\ce{...} (mhchem) pour les équations chimiques.`,
                path: beat.id,
              })
            }
          }

          if (command.type === "MOLECULE") {
            try {
              await renderMoleculeSvg(command.content, command.position.w ?? 360, command.position.h ?? 250)
            } catch (error) {
              errors.push({
                code: "invalid_molecule",
                message: `MOLECULE ${command.id}: ${error instanceof Error ? error.message : String(error)}. Corrige le SMILES et les indices de surlignage.`,
                path: beat.id,
              })
            }
          }

          if (command.type === "PATHWAY") {
            try {
              const pathway = getPathway(command.content.pathwayId as PathwayId)
              const known = new Set([
                ...pathway.steps.map((step) => step.id),
                ...pathway.nodes.map((node) => node.id),
              ])
              for (const focus of command.content.focusStepIds ?? []) {
                if (!known.has(focus)) {
                  errors.push({
                    code: "invalid_pathway_focus",
                    message: `PATHWAY ${command.id}: « ${focus} » n'existe pas dans ${pathway.id}. Utilise uniquement les ids fournis pour cette voie.`,
                    path: beat.id,
                  })
                }
              }
            } catch (error) {
              errors.push({
                code: "invalid_pathway",
                message: `PATHWAY ${command.id}: ${error instanceof Error ? error.message : String(error)}`,
                path: beat.id,
              })
            }
          }

          if (command.type === "IMAGE") {
            errors.push({
              code: "image_not_available",
              message: `IMAGE ${command.id}: aucune image source n'est disponible pour ce cours. Remplace-la par TEXT, FORMULA ou MOLECULE.`,
              path: beat.id,
            })
          }

          commandIds.add(command.id)
          earlierCommands.set(command.id, command)
        }
      }
    }
  }

  if (beatCount > MAX_BEATS_PER_COURSE) {
    errors.push({
      code: "too_many_beats",
      message: `Le script contient ${beatCount} beats (maximum ${MAX_BEATS_PER_COURSE}). Regroupe les explications.`,
    })
  }
  if (speechChars > MAX_SPEECH_CHARS_PER_COURSE) {
    errors.push({
      code: "speech_too_long",
      message: `La narration totale fait ${speechChars} caractères (maximum ${MAX_SPEECH_CHARS_PER_COURSE}). Condense le script.`,
    })
  }
  if (commandCount > MAX_COMMANDS_PER_COURSE) {
    errors.push({
      code: "too_many_commands",
      message: `Le script contient ${commandCount} commandes (maximum ${MAX_COMMANDS_PER_COURSE}).`,
    })
  }

  const uncoveredSourceIds = [...validSourceIds].filter((id) => !coveredSourceIds.has(id))
  if (uncoveredSourceIds.length) {
    errors.push({
      code: "uncovered_sources",
      message: `Sources non expliquées : ${uncoveredSourceIds.join(", ")}. Chaque extrait [sN] et pièce jointe [mN] du cours doit être expliqué par au moins un beat.`,
    })
  }
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    sourceCoverage: validSourceIds.size ? coveredSourceIds.size / validSourceIds.size : 0,
    uncoveredSourceIds,
    stats: {
      chapters: chapterIds.size,
      scenes: sceneIds.size,
      beats: beatCount,
      commands: commandCount,
      speechChars,
    },
  }
}

/**
 * Validation d'une réponse LIVE : commandes sur la couche « live », cibles
 * limitées aux commandes de la réponse (le contexte du tableau est en lecture
 * seule ; le professeur ajoute de nouveaux objets sans casser le cours).
 */
export async function validateLiveCommands(
  commandsBySegment: DraftBoardCommand[][],
  allowedTargetIds: Set<string> = new Set(),
  speeches: string[] = [],
): Promise<{ errors: ValidationIssue[]; warnings: ValidationIssue[] }> {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const earlier = new Map<string, DraftBoardCommand>()
  const seenIds = new Set<string>()
  for (const [segmentIndex, commands] of commandsBySegment.entries()) {
    const speech = speeches[segmentIndex]
    const cueIndices = speech
      ? resolveSpeechCues(speech, commands.map((command) => command.cue))
      : []
    const cueIndexById = new Map<string, number>()
    for (const [commandIndex, command] of commands.entries()) {
      cueIndexById.set(command.id, cueIndices[commandIndex] ?? 0)
    }
    for (const command of commands) {
      const path = `segment:${segmentIndex}`
      if (speech !== undefined && command.cue && (cueIndexById.get(command.id) ?? 0) < 0) {
        errors.push({
          code: "cue_not_found",
          message: `Commande LIVE ${command.id}: le cue « ${command.cue} » n'apparaît pas dans le speech du segment ${segmentIndex}.`,
          path,
        })
      }
      if (seenIds.has(command.id)) {
        errors.push({ code: "duplicate_id", message: `Commande LIVE ${command.id}: identifiant en double.`, path })
      }
      seenIds.add(command.id)
      // En réponse LIVE, l'absence de couche est normalisée en « live » ;
      // toute autre valeur que « live » est refusée.
      if (command.layer && command.layer !== "live") {
        errors.push({ code: "invalid_layer", message: `Commande LIVE ${command.id}: layer doit valoir « live ».`, path })
      }
      if (command.type === "FORMULA" || command.type === "REACTION") {
        const check = validateFormula(command.content)
        if (!check.valid) {
          errors.push({ code: "invalid_formula", message: `Commande LIVE ${command.id}: LaTeX invalide (${check.error}).`, path })
        }
      }
      if (command.type === "MOLECULE") {
        try {
          await renderMoleculeSvg(command.content, command.position.w ?? 320, command.position.h ?? 220)
        } catch (error) {
          errors.push({
            code: "invalid_molecule",
            message: `Commande LIVE ${command.id}: ${error instanceof Error ? error.message : String(error)}.`,
            path,
          })
        }
      }
      if (command.type === "PATHWAY") {
        try {
          const pathway = getPathway(command.content.pathwayId as PathwayId)
          const known = new Set(pathway.steps.map((step) => step.id))
          for (const focus of command.content.focusStepIds ?? []) {
            if (!known.has(focus)) {
              errors.push({ code: "invalid_pathway_focus", message: `Commande LIVE ${command.id}: focus inconnu ${focus}.`, path })
            }
          }
        } catch (error) {
          errors.push({ code: "invalid_pathway", message: `Commande LIVE ${command.id}: ${String(error)}`, path })
        }
      }
      if (command.type === "IMAGE") {
        warnings.push({ code: "image_not_available", message: `Commande LIVE ${command.id}: image ignorée (aucun asset).`, path })
      }
      if (command.type === "CIRCLE" || command.type === "HIGHLIGHT") {
        const targetId = command.content.targetCommandId
        if (!earlier.has(targetId) && !allowedTargetIds.has(targetId)) {
          warnings.push({
            code: "live_target_unresolved",
            message: `Commande LIVE ${command.id}: cible « ${targetId} » absente de la réponse ; elle sera ignorée à l'affichage.`,
            path,
          })
        }
        const targetCue = cueIndexById.get(targetId)
        if (targetCue !== undefined && targetCue > (cueIndexById.get(command.id) ?? 0)) {
          errors.push({
            code: "cue_before_target",
            message: `Commande LIVE ${command.id}: son cue précède celui de la cible « ${targetId} ».`,
            path,
          })
        }
      }
      if (command.type === "ERASE") {
        if (command.content.scope && command.content.scope !== "live") {
          errors.push({
            code: "invalid_erase_scope",
            message: `Commande LIVE ${command.id}: en LIVE, ERASE ne peut effacer que la couche « live ».`,
            path,
          })
        }
        for (const targetId of command.content.targetCommandIds ?? []) {
          if (allowedTargetIds.has(targetId) && !earlier.has(targetId)) {
            errors.push({
              code: "live_erase_lesson",
              message: `Commande LIVE ${command.id}: impossible d'effacer l'objet du cours « ${targetId} ».`,
              path,
            })
          } else if (!earlier.has(targetId)) {
            warnings.push({
              code: "live_erase_unresolved",
              message: `Commande LIVE ${command.id}: cible d'effacement inconnue ${targetId}.`,
              path,
            })
          }
        }
      }
      earlier.set(command.id, command)
    }
  }
  return { errors, warnings }
}
