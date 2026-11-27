import {
  Fragment,
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import './App.css'
import seedInventory from './data/inventory.json'
import {
  buildPlacementTags,
  buildReviewPrompt,
  normalizeForSearch,
  normalizeInventoryItem,
  toEnrichedItem,
  toStorageItemRow,
  type EnrichedItem,
  type InventoryItem,
  type ItemStatus,
  type ReviewPromptResponse,
  type StorageItemRow,
  fromStorageItemRow,
} from './lib/inventory'
import { digestPassword, isEditPasswordConfigured, isSupabaseConfigured, sharedPasswordDigest, supabase } from './lib/supabase'
type Stat = {
  label: string
  value: string
}

type InventoryDraft = {
  id?: string
  name: string
  area: string
  location: string
  parentLabel: string
  childLabel: string
  reason: string
  aliasesText: string
  tagsText: string
  status: ItemStatus
  stagingNote: string
  llmSuggestion: string
}

type PlacementDraft = {
  area: string
  location: string
  parentLabel: string
  childLabel: string
}

type EditorMode = 'create' | 'edit' | null

type ViewTab = 'all' | 'active' | 'staging'

type FeedbackTone = 'success' | 'error' | 'info'

type Feedback = {
  tone: FeedbackTone
  text: string
}

type FormErrors = Partial<Record<'name' | 'area' | 'location' | 'parentLabel' | 'childLabel', string>>

const sourceUrl = 'https://gemini.google.com/share/9ed1050e454e'
const tokenStorageKey = 'storage-organizer-editor'

const suggestionKeywords = ['驗電筆', 'WAGO', '螺絲', '鉸鏈', 'RJ45', '止洩帶', '電池', '延長線']

const synonymGroups = [
  ['延長線', '排插', '插座延長'],
  ['合頁', '鉸鏈'],
  ['網路頭', 'RJ45'],
  ['止洩帶', '密封帶'],
  ['束帶', '理線器', '理線束帶'],
  ['螺絲', '螺栓'],
  ['變壓器', '電源模組'],
]

const workflowIdeas = [
  '先把新物品丟進暫存區，寫下用途、使用頻率、危險性、是否怕潮。',
  '按一下「複製 LLM 覆核提示詞」，貼給高階 LLM 做結構評分與歸位建議。',
  '把 LLM 回覆貼回暫存物品的「LLM 建議」，再手動確認或直接歸檔。',
  '歸檔前逐件複核 LLM 給的位置，避免相似物品被塞進同一個分類。',
]

const feedbackIcon: Record<FeedbackTone, string> = {
  success: '✓',
  error: '!',
  info: 'i',
}

const emptyDraft = (status: ItemStatus = 'active'): InventoryDraft => ({
  name: '',
  area: '',
  location: '',
  parentLabel: '',
  childLabel: '',
  reason: '',
  aliasesText: '',
  tagsText: '',
  status,
  stagingNote: '',
  llmSuggestion: '',
})

const fallbackSeedItems = (seedInventory as InventoryItem[]).map((item) => normalizeInventoryItem(item))

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildSearchVariants(token: string) {
  const normalizedToken = normalizeForSearch(token)
  const variants = new Set([normalizedToken])

  for (const group of synonymGroups) {
    const normalizedGroup = group.map(normalizeForSearch)
    if (normalizedGroup.includes(normalizedToken)) {
      normalizedGroup.forEach((variant) => variants.add(variant))
    }
  }

  return [...variants]
}

function buildHighlightTokens(query: string) {
  return query
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
}

function highlightText(text: string, query: string) {
  const tokens = buildHighlightTokens(query)

  if (tokens.length === 0) {
    return text
  }

  const matcher = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi')
  const parts = text.split(matcher)

  return parts.map((part, index) => {
    const isMatch = tokens.some((token) => normalizeForSearch(token) === normalizeForSearch(part))

    if (!isMatch) {
      return <Fragment key={`${part}-${index}`}>{part}</Fragment>
    }

    return <mark key={`${part}-${index}`}>{part}</mark>
  })
}

function parseDelimitedText(value: string) {
  return value
    .split(/[,\n、]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function uniqueValues(values: string[]) {
  return [...new Set(values.filter(Boolean))]
}

function emptyPlacementDraft(): PlacementDraft {
  return {
    area: '',
    location: '',
    parentLabel: '',
    childLabel: '',
  }
}

function toPlacementDraft(item: Pick<EnrichedItem, 'area' | 'location' | 'parentLabel' | 'childLabel'>): PlacementDraft {
  return {
    area: item.area,
    location: item.location,
    parentLabel: item.parentLabel,
    childLabel: item.childLabel,
  }
}

function hasCompletePlacement(placement: PlacementDraft) {
  return Boolean(placement.area && placement.location && placement.parentLabel && placement.childLabel)
}

function mergePlacementTags(existingItem: InventoryItem | undefined, nextItem: InventoryItem) {
  const existingPlacementTags = new Set(existingItem ? buildPlacementTags(existingItem) : [])
  const customTags = existingItem?.tags.filter((tag) => !existingPlacementTags.has(tag)) ?? []

  return uniqueValues([...customTags, ...buildPlacementTags(nextItem)])
}

function toDraft(item: EnrichedItem): InventoryDraft {
  return {
    id: item.id,
    name: item.name,
    area: item.area,
    location: item.location,
    parentLabel: item.parentLabel,
    childLabel: item.childLabel,
    reason: item.reason,
    aliasesText: item.aliases.join(', '),
    tagsText: item.tags.join(', '),
    status: item.status,
    stagingNote: item.stagingNote ?? '',
    llmSuggestion: item.llmSuggestion ?? '',
  }
}

async function copyToClipboard(text: string) {
  await navigator.clipboard.writeText(text)
}

/**
 * Only messages we author ourselves are user-safe. Everything else
 * (Supabase/network internals) is replaced with a plain Chinese fallback
 * so raw English stacks never reach the UI.
 */
class UserFacingError extends Error {}

function userError(message: string) {
  return new UserFacingError(message)
}

function describeError(error: unknown, fallback: string) {
  if (error instanceof UserFacingError && error.message) {
    return error.message
  }

  return fallback
}

function App() {
  const [items, setItems] = useState<InventoryItem[]>([])
  const [lastUpdated, setLastUpdated] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedArea, setSelectedArea] = useState('全部區域')
  const [selectedLocation, setSelectedLocation] = useState('全部位置')
  const [selectedParent, setSelectedParent] = useState('全部大類')
  const [selectedChild, setSelectedChild] = useState('全部子類')
  const [activeTab, setActiveTab] = useState<ViewTab>('all')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [authToken, setAuthToken] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [authError, setAuthError] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [editorMode, setEditorMode] = useState<EditorMode>(null)
  const [draft, setDraft] = useState<InventoryDraft>(emptyDraft())
  const [formErrors, setFormErrors] = useState<FormErrors>({})
  const [promptSummary, setPromptSummary] = useState<ReviewPromptResponse['summary'] | null>(null)
  const [hasLoadedCloudData, setHasLoadedCloudData] = useState(false)
  const [quickMoveItemId, setQuickMoveItemId] = useState<string | null>(null)
  const [quickMoveDraft, setQuickMoveDraft] = useState<PlacementDraft>(emptyPlacementDraft())
  const [quickAddOpen, setQuickAddOpen] = useState(false)
  const [quickAddName, setQuickAddName] = useState('')
  const [quickAddNote, setQuickAddNote] = useState('')
  const [quickAddError, setQuickAddError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<EnrichedItem | null>(null)
  const [loginFocusSignal, setLoginFocusSignal] = useState(0)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const loginInputRef = useRef<HTMLInputElement>(null)
  const quickAddInputRef = useRef<HTMLInputElement>(null)
  const quickAddSubmittingRef = useRef(false)
  const editorNameInputRef = useRef<HTMLInputElement>(null)
  const deleteConfirmRef = useRef<HTMLDivElement>(null)
  const deleteCancelRef = useRef<HTMLButtonElement>(null)

  const inventory = useMemo(() => items.map(toEnrichedItem), [items])
  const activeItems = useMemo(() => inventory.filter((item) => item.status === 'active'), [inventory])
  const stagingItems = useMemo(() => inventory.filter((item) => item.status === 'staging'), [inventory])

  const draftAreaOptions = useMemo(
    () => uniqueValues([draft.area, ...activeItems.map((item) => item.area)]),
    [activeItems, draft.area],
  )

  const draftLocationOptions = useMemo(() => {
    const candidates =
      draft.area === ''
        ? activeItems
        : activeItems.filter((item) => item.area === draft.area)

    return uniqueValues([draft.location, ...candidates.map((item) => item.location)])
  }, [activeItems, draft.area, draft.location])

  const draftParentOptions = useMemo(() => {
    const candidates = activeItems.filter((item) => {
      if (draft.area && item.area !== draft.area) {
        return false
      }

      if (draft.location && item.location !== draft.location) {
        return false
      }

      return true
    })

    return uniqueValues([draft.parentLabel, ...candidates.map((item) => item.parentLabel)])
  }, [activeItems, draft.area, draft.location, draft.parentLabel])

  const draftChildOptions = useMemo(() => {
    const candidates = activeItems.filter((item) => {
      if (draft.area && item.area !== draft.area) {
        return false
      }

      if (draft.location && item.location !== draft.location) {
        return false
      }

      if (draft.parentLabel && item.parentLabel !== draft.parentLabel) {
        return false
      }

      return true
    })

    return uniqueValues([draft.childLabel, ...candidates.map((item) => item.childLabel)])
  }, [activeItems, draft.area, draft.location, draft.parentLabel, draft.childLabel])

  const quickMoveAreaOptions = useMemo(
    () => uniqueValues([quickMoveDraft.area, ...activeItems.map((item) => item.area)]),
    [activeItems, quickMoveDraft.area],
  )

  const quickMoveLocationOptions = useMemo(() => {
    const candidates =
      quickMoveDraft.area === ''
        ? activeItems
        : activeItems.filter((item) => item.area === quickMoveDraft.area)

    return uniqueValues([quickMoveDraft.location, ...candidates.map((item) => item.location)])
  }, [activeItems, quickMoveDraft.area, quickMoveDraft.location])

  const quickMoveParentOptions = useMemo(() => {
    const candidates = activeItems.filter((item) => {
      if (quickMoveDraft.area && item.area !== quickMoveDraft.area) {
        return false
      }

      if (quickMoveDraft.location && item.location !== quickMoveDraft.location) {
        return false
      }

      return true
    })

    return uniqueValues([quickMoveDraft.parentLabel, ...candidates.map((item) => item.parentLabel)])
  }, [activeItems, quickMoveDraft.area, quickMoveDraft.location, quickMoveDraft.parentLabel])

  const quickMoveChildOptions = useMemo(() => {
    const candidates = activeItems.filter((item) => {
      if (quickMoveDraft.area && item.area !== quickMoveDraft.area) {
        return false
      }

      if (quickMoveDraft.location && item.location !== quickMoveDraft.location) {
        return false
      }

      if (quickMoveDraft.parentLabel && item.parentLabel !== quickMoveDraft.parentLabel) {
        return false
      }

      return true
    })

    return uniqueValues([quickMoveDraft.childLabel, ...candidates.map((item) => item.childLabel)])
  }, [activeItems, quickMoveDraft.area, quickMoveDraft.location, quickMoveDraft.parentLabel, quickMoveDraft.childLabel])

  const loadItems = useCallback(
    async (showLoader: boolean) => {
      if (showLoader) {
        setIsLoading(true)
      }

      try {
        if (!supabase) {
          setItems(fallbackSeedItems)
          const fallbackUpdatedAt = [...fallbackSeedItems]
            .map((item) => item.updatedAt || item.createdAt || '')
            .sort()
            .at(-1)
          setLastUpdated(fallbackUpdatedAt || '')
          setLoadError('')
          return
        }

        const { data, error } = await supabase
          .from('storage_items')
          .select('*')
          .order('updated_at', { ascending: false })

        if (error) {
          throw error
        }

        const nextItems = ((data ?? []) as StorageItemRow[]).map((row) => fromStorageItemRow(row))
        const latestUpdatedAt = [...nextItems]
          .map((item) => item.updatedAt || item.createdAt || '')
          .sort()
          .at(-1)

        setItems(nextItems)
        setLastUpdated(latestUpdatedAt || '')
        setHasLoadedCloudData(true)
        setLoadError('')
      } catch {
        setLoadError('無法連線到共享資料庫，請確認網路連線後再試一次。')
      } finally {
        if (showLoader) {
          setIsLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    const savedToken = window.localStorage.getItem(tokenStorageKey)
    if (savedToken) {
      setAuthToken(savedToken)
    }
    void loadItems(true)
  }, [loadItems])

  useEffect(() => {
    if (!supabase) {
      return
    }

    const intervalId = window.setInterval(() => {
      void loadItems(false)
    }, 15000)

    return () => window.clearInterval(intervalId)
  }, [loadItems])

  // Global keyboard shortcuts: "/" focuses search, Escape clears it.
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      // Isolate global shortcuts while a dialog owns the focus.
      if (quickAddOpen || deleteTarget || editorMode !== null) {
        return
      }

      const target = event.target as HTMLElement | null
      const isTyping =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement

      if (event.key === '/' && !isTyping) {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }

      if (event.key === 'Escape' && document.activeElement === searchInputRef.current) {
        event.preventDefault()
        setQuery('')
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown)

    return () => window.removeEventListener('keydown', handleGlobalKeyDown)
  }, [quickAddOpen, deleteTarget, editorMode])

  // Escape closes open dialogs.
  useEffect(() => {
    if (!quickAddOpen && !deleteTarget && editorMode === null) {
      return
    }

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }

      if (deleteTarget) {
        setDeleteTarget(null)
        return
      }

      if (editorMode !== null) {
        setEditorMode(null)
        setDraft(emptyDraft())
        setFormErrors({})
        return
      }

      setQuickAddOpen(false)
      setQuickAddError('')
    }

    window.addEventListener('keydown', handleEscape)

    return () => window.removeEventListener('keydown', handleEscape)
  }, [quickAddOpen, deleteTarget, editorMode])

  // Focus the quick-add name field when the modal opens.
  useEffect(() => {
    if (quickAddOpen) {
      quickAddInputRef.current?.focus()
    }
  }, [quickAddOpen])

  // Focus the editor name field when the editor modal opens.
  useEffect(() => {
    if (editorMode !== null) {
      editorNameInputRef.current?.focus()
    }
  }, [editorMode])

  // Focus the delete confirmation dialog when it opens.
  useEffect(() => {
    if (deleteTarget) {
      // Focus the safe "cancel" action so Enter never deletes by accident.
      deleteCancelRef.current?.focus()
      deleteConfirmRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [deleteTarget])

  // Focus and reveal the unlock field when the user is asked to unlock.
  useEffect(() => {
    if (loginFocusSignal > 0 && loginInputRef.current) {
      loginInputRef.current.focus()
      loginInputRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [loginFocusSignal])

  const areas = useMemo(
    () => ['全部區域', ...new Set(activeItems.map((item) => item.area))],
    [activeItems],
  )

  const locationCandidates = useMemo(() => {
    return activeItems.filter((item) => {
      if (selectedArea !== '全部區域' && item.area !== selectedArea) {
        return false
      }

      return true
    })
  }, [activeItems, selectedArea])

  const locations = useMemo(
    () => ['全部位置', ...new Set(locationCandidates.map((item) => item.location))],
    [locationCandidates],
  )

  const parentCandidates = useMemo(() => {
    return activeItems.filter((item) => {
      if (selectedArea !== '全部區域' && item.area !== selectedArea) {
        return false
      }

      if (selectedLocation !== '全部位置' && item.location !== selectedLocation) {
        return false
      }

      return true
    })
  }, [activeItems, selectedArea, selectedLocation])

  const parentLabels = useMemo(
    () => ['全部大類', ...new Set(parentCandidates.map((item) => item.parentLabel))],
    [parentCandidates],
  )

  const childCandidates = useMemo(() => {
    return activeItems.filter((item) => {
      if (selectedArea !== '全部區域' && item.area !== selectedArea) {
        return false
      }

      if (selectedLocation !== '全部位置' && item.location !== selectedLocation) {
        return false
      }

      if (selectedParent !== '全部大類' && item.parentLabel !== selectedParent) {
        return false
      }

      return true
    })
  }, [activeItems, selectedArea, selectedLocation, selectedParent])

  const childLabels = useMemo(
    () => ['全部子類', ...new Set(childCandidates.map((item) => item.childLabel))],
    [childCandidates],
  )

  const filteredItems = useMemo(() => {
    const searchGroups = query
      .split(/\s+/)
      .map((token: string) => token.trim())
      .filter(Boolean)
      .map(buildSearchVariants)

    return activeItems.filter((item) => {
      if (selectedArea !== '全部區域' && item.area !== selectedArea) {
        return false
      }

      if (selectedLocation !== '全部位置' && item.location !== selectedLocation) {
        return false
      }

      if (selectedParent !== '全部大類' && item.parentLabel !== selectedParent) {
        return false
      }

      if (selectedChild !== '全部子類' && item.childLabel !== selectedChild) {
        return false
      }

      if (searchGroups.length === 0) {
        return true
      }

      return searchGroups.every((variants: string[]) =>
        variants.some((variant: string) => item.normalizedSearchText.includes(variant)),
      )
    })
  }, [activeItems, query, selectedArea, selectedLocation, selectedParent, selectedChild])

  const filteredStagingItems = useMemo(() => {
    const searchGroups = query
      .split(/\s+/)
      .map((token: string) => token.trim())
      .filter(Boolean)
      .map(buildSearchVariants)

    return stagingItems.filter((item) => {
      if (searchGroups.length === 0) {
        return true
      }

      return searchGroups.every((variants: string[]) =>
        variants.some((variant: string) => item.normalizedSearchText.includes(variant)),
      )
    })
  }, [query, stagingItems])

  const activeFilters = useMemo(() => {
    const chips: { key: string; label: string; onRemove: () => void }[] = []

    if (query.trim()) {
      chips.push({
        key: 'query',
        label: `關鍵字：${query.trim()}`,
        onRemove: () => setQuery(''),
      })
    }

    if (selectedArea !== '全部區域') {
      chips.push({
        key: 'area',
        label: `區域：${selectedArea}`,
        onRemove: () => {
          setSelectedArea('全部區域')
          setSelectedLocation('全部位置')
          setSelectedParent('全部大類')
          setSelectedChild('全部子類')
        },
      })
    }

    if (selectedLocation !== '全部位置') {
      chips.push({
        key: 'location',
        label: `位置：${selectedLocation}`,
        onRemove: () => {
          setSelectedLocation('全部位置')
          setSelectedParent('全部大類')
          setSelectedChild('全部子類')
        },
      })
    }

    if (selectedParent !== '全部大類') {
      chips.push({
        key: 'parent',
        label: `大類：${selectedParent}`,
        onRemove: () => {
          setSelectedParent('全部大類')
          setSelectedChild('全部子類')
        },
      })
    }

    if (selectedChild !== '全部子類') {
      chips.push({
        key: 'child',
        label: `子類：${selectedChild}`,
        onRemove: () => setSelectedChild('全部子類'),
      })
    }

    return chips
  }, [query, selectedArea, selectedLocation, selectedParent, selectedChild])

  const hasActiveFilters = activeFilters.length > 0
  const trimmedQuery = query.trim()
  const hasFacetFilters =
    selectedArea !== '全部區域' ||
    selectedLocation !== '全部位置' ||
    selectedParent !== '全部大類' ||
    selectedChild !== '全部子類'

  const quickAddDuplicateMatches = useMemo(() => {
    const normalized = normalizeForSearch(quickAddName)
    if (!normalized) {
      return []
    }

    return inventory
      .filter((item) => {
        if (normalizeForSearch(item.name) === normalized) {
          return true
        }
        return item.aliases.some((alias) => normalizeForSearch(alias) === normalized)
      })
      .slice(0, 3)
  }, [inventory, quickAddName])

  const areaCards = useMemo(() => {
    const counts = activeItems.reduce<Record<string, number>>((accumulator, item) => {
      accumulator[item.area] = (accumulator[item.area] ?? 0) + 1
      return accumulator
    }, {})

    return Object.entries(counts)
      .map(([area, count]) => ({ area, count }))
      .sort((left, right) => right.count - left.count)
  }, [activeItems])

  const stats = useMemo<Stat[]>(
    () => [
      { label: '正式收納', value: String(activeItems.length) },
      { label: '暫存區', value: String(stagingItems.length) },
      { label: '收納區域', value: String(areas.length - 1) },
      { label: '櫃位/位置', value: String(locations.length - 1) },
    ],
    [activeItems.length, areas.length, locations.length, stagingItems.length],
  )

  const handleCopyPath = async (item: EnrichedItem) => {
    try {
      await copyToClipboard(item.path)
      setCopiedId(item.id)
      window.setTimeout(
        () => setCopiedId((current: string | null) => (current === item.id ? null : current)),
        1800,
      )
    } catch {
      setCopiedId(null)
      setFeedback({
        tone: 'error',
        text: '無法複製路徑，請確認瀏覽器已允許剪貼簿存取。',
      })
    }
  }

  const handleQueryChange = (event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value)
  }

  const handleAreaChange = (event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedArea(event.target.value)
    setSelectedLocation('全部位置')
    setSelectedParent('全部大類')
    setSelectedChild('全部子類')
  }

  const handleLocationChange = (event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedLocation(event.target.value)
    setSelectedParent('全部大類')
    setSelectedChild('全部子類')
  }

  const handleParentChange = (event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedParent(event.target.value)
    setSelectedChild('全部子類')
  }

  const handleChildChange = (event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedChild(event.target.value)
  }

  const clearFilters = () => {
    setQuery('')
    setSelectedArea('全部區域')
    setSelectedLocation('全部位置')
    setSelectedParent('全部大類')
    setSelectedChild('全部子類')
  }

  const handlePasswordChange = (event: ChangeEvent<HTMLInputElement>) => {
    setPassword(event.target.value)
    if (authError) {
      setAuthError('')
    }
  }

  const handleDraftChange =
    (field: keyof InventoryDraft) =>
    (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
      setDraft((current) => ({
        ...current,
        [field]: event.target.value,
      }))
      // Clear the stale inline error as soon as the user edits the field.
      setFormErrors((current) => {
        const key = field as keyof FormErrors
        if (!current[key]) {
          return current
        }
        const next = { ...current }
        delete next[key]
        return next
      })
    }

  const handlePlacementChange =
    (field: 'area' | 'location' | 'parentLabel' | 'childLabel' | 'status') =>
    (event: ChangeEvent<HTMLSelectElement>) => {
      const value = event.target.value

      // Clear the stale inline error for the edited field, plus every
      // downstream placement field that was reset by this change.
      setFormErrors((current) => {
        const next = { ...current }

        if (field === 'status') {
          if (value === 'staging') {
            delete next.area
            delete next.location
            delete next.parentLabel
            delete next.childLabel
          }
        } else {
          delete next[field]
        }

        if (field === 'area') {
          delete next.location
          delete next.parentLabel
          delete next.childLabel
        } else if (field === 'location') {
          delete next.parentLabel
          delete next.childLabel
        } else if (field === 'parentLabel') {
          delete next.childLabel
        }

        return next
      })

      setDraft((current) => {
        if (field === 'status') {
          return {
            ...current,
            status: value as ItemStatus,
          }
        }

        if (field === 'area') {
          return {
            ...current,
            area: value,
            location: '',
            parentLabel: '',
            childLabel: '',
          }
        }

        if (field === 'location') {
          return {
            ...current,
            location: value,
            parentLabel: '',
            childLabel: '',
          }
        }

        if (field === 'parentLabel') {
          return {
            ...current,
            parentLabel: value,
            childLabel: '',
          }
        }

        return {
          ...current,
          childLabel: value,
        }
      })
    }

  const handleQuickMovePlacementChange =
    (field: keyof PlacementDraft) =>
    (event: ChangeEvent<HTMLSelectElement>) => {
      const value = event.target.value

      setQuickMoveDraft((current) => {
        if (field === 'area') {
          return {
            area: value,
            location: '',
            parentLabel: '',
            childLabel: '',
          }
        }

        if (field === 'location') {
          return {
            ...current,
            location: value,
            parentLabel: '',
            childLabel: '',
          }
        }

        if (field === 'parentLabel') {
          return {
            ...current,
            parentLabel: value,
            childLabel: '',
          }
        }

        return {
          ...current,
          childLabel: value,
        }
      })
    }

  const handleLogin = async (event: { preventDefault: () => void }) => {
    event.preventDefault()
    setAuthError('')

    try {
      if (!supabase) {
        throw userError('尚未連接共享資料庫，請先完成雲端設定。')
      }

      if (!password) {
        throw userError('請輸入共享密碼後再送出。')
      }

      if (!isEditPasswordConfigured) {
        throw userError('尚未設定共享密碼，管理員需先設定環境變數後才能解鎖編輯模式。')
      }

      let digest = ''

      try {
        digest = await digestPassword(password)
      } catch {
        throw userError('目前的連線環境不支援安全驗證，請改用 HTTPS 或 localhost 開啟本頁。')
      }

      if (digest !== sharedPasswordDigest) {
        throw userError('密碼不正確，請確認後再試一次。')
      }

      setAuthToken('granted')
      window.localStorage.setItem(tokenStorageKey, 'granted')
      setPassword('')
      setFeedback({ tone: 'success', text: '已解鎖編輯模式。' })
    } catch (error) {
      setAuthError(describeError(error, '無法解鎖編輯模式，請稍後再試。'))
    }
  }

  const handleLogout = () => {
    setAuthToken(null)
    window.localStorage.removeItem(tokenStorageKey)
    setEditorMode(null)
    setDraft(emptyDraft())
    setFormErrors({})
    setQuickMoveItemId(null)
    setQuickMoveDraft(emptyPlacementDraft())
    setFeedback({ tone: 'info', text: '已回到唯讀檢視模式。' })
  }

  const startCreate = (status: ItemStatus) => {
    setEditorMode('create')
    setDraft(emptyDraft(status))
    setFormErrors({})
    setQuickMoveItemId(null)
    setQuickMoveDraft(emptyPlacementDraft())
    setFeedback(null)
  }

  const openQuickAddWithName = (initialName = '') => {
    setQuickAddName(initialName.trim())
    setQuickAddNote('')
    setQuickAddError('')
    setQuickAddOpen(true)
  }

  const submitQuickAdd = async () => {
    if (isSaving || quickAddSubmittingRef.current) {
      return
    }

    const name = quickAddName.trim()

    if (!name) {
      setQuickAddError('請先填寫物品名稱。')
      return
    }

    if (isReadOnly) {
      setQuickAddError('目前為唯讀展示模式，無法新增物品。請先完成共享資料庫設定。')
      return
    }

    if (!authToken) {
      setQuickAddOpen(false)
      setQuickAddError('')
      setFeedback({
        tone: 'error',
        text: '請先解鎖編輯模式後再新增物品，已為你帶到解鎖欄位。',
      })
      setLoginFocusSignal((current) => current + 1)
      return
    }

    setQuickAddError('')
    quickAddSubmittingRef.current = true

    try {
      await persistItem(
        {
          name,
          stagingNote: quickAddNote.trim(),
          status: 'staging',
        },
        {
          successMessage: `「${name}」已加入暫存區。`,
          onSuccess: () => {
            setQuickAddOpen(false)
            setQuickAddName('')
            setQuickAddNote('')
            setQuickAddError('')
          },
          onError: (message) => {
            setQuickAddError(`新增失敗：${message}`)
          },
        },
      )
    } finally {
      quickAddSubmittingRef.current = false
    }
  }

  const startEdit = (item: EnrichedItem) => {
    setEditorMode('edit')
    setDraft(toDraft(item))
    setFormErrors({})
    setQuickMoveItemId(null)
    setQuickMoveDraft(emptyPlacementDraft())
    setFeedback(null)
  }

  const cancelEdit = () => {
    setEditorMode(null)
    setDraft(emptyDraft())
    setFormErrors({})
  }

  const cancelQuickMove = () => {
    setQuickMoveItemId(null)
    setQuickMoveDraft(emptyPlacementDraft())
  }

  const startQuickMove = (item: EnrichedItem) => {
    if (quickMoveItemId === item.id) {
      cancelQuickMove()
      return
    }

    setEditorMode(null)
    setDraft(emptyDraft())
    setQuickMoveItemId(item.id)
    setQuickMoveDraft(toPlacementDraft(item))
    setFeedback(null)
  }

  const persistItem = async (
    input: Partial<InventoryItem>,
    options: {
      successMessage: string
      refreshPlacementTags?: boolean
      onSuccess?: () => void
      onError?: (message: string) => void
    },
  ) => {
    if (!authToken) {
      setFeedback({ tone: 'error', text: '請先解鎖編輯模式後再儲存。' })
      setLoginFocusSignal((current) => current + 1)
      return
    }

    setIsSaving(true)
    setFeedback(null)

    try {
      if (!supabase) {
        throw userError('尚未連接共享資料庫，請先完成雲端設定。')
      }

      const existingItem = input.id ? items.find((item) => item.id === input.id) : undefined
      const basePayload = {
        id: existingItem?.id ?? input.id,
        name: input.name ?? existingItem?.name,
        area: input.area ?? existingItem?.area,
        location: input.location ?? existingItem?.location,
        parentLabel: input.parentLabel ?? existingItem?.parentLabel,
        childLabel: input.childLabel ?? existingItem?.childLabel,
        reason: input.reason ?? existingItem?.reason,
        aliases: input.aliases ?? existingItem?.aliases ?? [],
        tags: input.tags ?? existingItem?.tags ?? [],
        status: input.status ?? existingItem?.status ?? 'active',
        stagingNote: input.stagingNote ?? existingItem?.stagingNote,
        llmSuggestion: input.llmSuggestion ?? existingItem?.llmSuggestion,
        createdAt: existingItem?.createdAt ?? input.createdAt,
      }

      const normalizedItem = normalizeInventoryItem(basePayload)
      const itemForSave = options.refreshPlacementTags
        ? {
            ...normalizedItem,
            tags: mergePlacementTags(existingItem, normalizedItem),
          }
        : normalizedItem
      const row = toStorageItemRow(itemForSave)

      const { error } = existingItem
        ? await supabase.from('storage_items').upsert(row, { onConflict: 'id' })
        : await supabase.from('storage_items').insert(row)

      if (error) {
        throw userError('無法寫入共享資料庫，請確認連線狀態後再試一次。')
      }

      await loadItems(false)
      options.onSuccess?.()
      setFeedback({ tone: 'success', text: options.successMessage })
    } catch (error) {
      const message = describeError(error, '請確認網路連線後再試一次。')
      options.onError?.(message)
      setFeedback({
        tone: 'error',
        text: `儲存失敗：${message}`,
      })
    } finally {
      setIsSaving(false)
    }
  }

  const validateDraft = (status: ItemStatus): FormErrors => {
    const errors: FormErrors = {}

    if (!draft.name.trim()) {
      errors.name = '請填寫物品名稱。'
    }

    if (status === 'active') {
      if (!draft.area) errors.area = '請選擇區域。'
      if (!draft.location) errors.location = '請選擇位置。'
      if (!draft.parentLabel) errors.parentLabel = '請選擇大類。'
      if (!draft.childLabel) errors.childLabel = '請選擇子類。'
    }

    return errors
  }

  const saveDraft = async (statusOverride?: ItemStatus) => {
    const nextStatus = statusOverride ?? draft.status
    const errors = validateDraft(nextStatus)

    setFormErrors(errors)

    if (Object.keys(errors).length > 0) {
      setFeedback({
        tone: 'error',
        text: '有欄位尚未完成，請依標示修正後再儲存。',
      })
      return
    }

    await persistItem(
      {
        id: draft.id,
        name: draft.name.trim(),
        area: draft.area,
        location: draft.location,
        parentLabel: draft.parentLabel,
        childLabel: draft.childLabel,
        reason: draft.reason,
        aliases: parseDelimitedText(draft.aliasesText),
        tags: parseDelimitedText(draft.tagsText),
        status: nextStatus,
        stagingNote: draft.stagingNote,
        llmSuggestion: draft.llmSuggestion,
      },
      {
        successMessage: nextStatus === 'staging' ? '已儲存到暫存區。' : '已完成歸檔。',
        onSuccess: () => {
          setEditorMode(null)
          setDraft(emptyDraft())
          setFormErrors({})
        },
      },
    )
  }

  const deleteItem = async (item: EnrichedItem) => {
    if (!authToken) {
      setFeedback({ tone: 'error', text: '請先解鎖編輯模式後再刪除。' })
      setLoginFocusSignal((current) => current + 1)
      return
    }

    setIsSaving(true)

    try {
      if (!supabase) {
        throw userError('尚未連接共享資料庫，請先完成雲端設定。')
      }

      const { error } = await supabase.from('storage_items').delete().eq('id', item.id)

      if (error) {
        throw userError('無法從共享資料庫移除該物品，請稍後再試。')
      }

      await loadItems(false)
      if (draft.id === item.id) {
        cancelEdit()
      }
      setDeleteTarget(null)
      setFeedback({ tone: 'success', text: `已刪除「${item.name}」。` })
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: `刪除失敗：${describeError(error, '請確認網路連線後再試一次。')}`,
      })
    } finally {
      setIsSaving(false)
    }
  }

  const copyReviewPrompt = async () => {
    try {
      const payload = buildReviewPrompt(items)
      await copyToClipboard(payload.prompt)
      setPromptSummary(payload.summary)
      setFeedback({ tone: 'success', text: '已複製覆核提示詞，可直接貼給 LLM 模型。' })
    } catch {
      setFeedback({
        tone: 'error',
        text: '無法複製提示詞，請確認瀏覽器已允許剪貼簿存取。',
      })
    }
  }

  const copyStagingItemPrompt = async (item: EnrichedItem) => {
    const prompt = [
      '請協助判斷下列暫存物品的最佳收納位置。',
      `物品名稱：${item.name}`,
      `暫存說明：${item.stagingNote || '未填寫'}`,
      `目前候選位置：${item.path}`,
      `LLM 建議欄：${item.llmSuggestion || '尚未填寫'}`,
      `別名：${item.aliases.join(', ') || '無'}`,
      `標籤：${item.tags.join(', ') || '無'}`,
      `放置理由/背景：${item.reason || '未填寫'}`,
      '請回覆：1. 建議區域 2. 建議位置 3. 建議 Parent 4. 建議 Child 5. 原因 6. 若不適合歸檔請說明應維持暫存的理由。',
    ].join('\n')

    try {
      await copyToClipboard(prompt)
      setFeedback({ tone: 'success', text: `已複製「${item.name}」的提問片段。` })
    } catch {
      setFeedback({
        tone: 'error',
        text: '無法複製提問片段，請確認瀏覽器已允許剪貼簿存取。',
      })
    }
  }

  const promoteStagingItem = async (item: EnrichedItem) => {
    if (!item.area || !item.location || !item.parentLabel || !item.childLabel) {
      startEdit(item)
      setFeedback({
        tone: 'info',
        text: '這筆物品還沒有完整位置，請先補齊四層分類後再歸檔。',
      })
      return
    }

    await persistItem(
      {
        id: item.id,
        name: item.name,
        area: item.area,
        location: item.location,
        parentLabel: item.parentLabel,
        childLabel: item.childLabel,
        reason: item.reason,
        aliases: item.aliases,
        tags: item.tags,
        stagingNote: item.stagingNote,
        llmSuggestion: item.llmSuggestion,
        createdAt: item.createdAt,
          status: 'active',
      },
      {
        successMessage: `已將「${item.name}」從暫存區歸檔。`,
        refreshPlacementTags: true,
        onSuccess: () => {
          if (quickMoveItemId === item.id) {
            cancelQuickMove()
          }
        },
      },
    )
  }

  const saveQuickMove = async (item: EnrichedItem, nextStatus: ItemStatus) => {
    if (nextStatus === 'active' && !hasCompletePlacement(quickMoveDraft)) {
      setFeedback({
        tone: 'error',
        text: '歸檔或搬移前，請先完整選擇區域、位置、大類、子類。',
      })
      return
    }

    await persistItem(
      {
        id: item.id,
        name: item.name,
        area: quickMoveDraft.area,
        location: quickMoveDraft.location,
        parentLabel: quickMoveDraft.parentLabel,
        childLabel: quickMoveDraft.childLabel,
        reason: item.reason,
        aliases: item.aliases,
        tags: item.tags,
        status: nextStatus,
        stagingNote: item.stagingNote,
        llmSuggestion: item.llmSuggestion,
        createdAt: item.createdAt,
      },
      {
        successMessage:
          nextStatus === 'active' && item.status === 'staging'
            ? `已定位並歸檔「${item.name}」。`
            : item.status === 'staging'
              ? `已更新「${item.name}」的候選位置。`
              : `已搬移「${item.name}」到新位置。`,
        refreshPlacementTags: true,
        onSuccess: cancelQuickMove,
      },
    )
  }

  const hasEditor = editorMode !== null
  const isLoggedIn = Boolean(authToken)
  const isReadOnly = !isSupabaseConfigured || !isEditPasswordConfigured
  const syncStatusText = isReadOnly
    ? !isSupabaseConfigured
      ? '尚未連接共享資料庫，目前顯示唯讀資料。'
      : '尚未設定共享密碼，目前顯示唯讀資料。'
    : hasLoadedCloudData
      ? '已連接共享資料庫，多裝置同步中。'
      : '正在連接共享資料庫。'
  const accessStateText = isReadOnly
    ? '目前為唯讀展示模式。'
    : isLoggedIn
      ? '已解鎖編輯模式。'
      : '需輸入共享密碼解鎖。'

  const showActivePanel = activeTab !== 'staging'
  const showStagingPanel = activeTab !== 'active'

  return (
    <main className="app-shell">
      <section className="hero-section">
        <div className="hero-copy">
          <span className="eyebrow">新家物資分流清單</span>
          <h1>極簡收納定位系統</h1>
          <p className="hero-description">
            把新買的東西先丟進暫存區，累積一批再交給 LLM 覆核位置，收納結構從此不再打結。
          </p>
          <div className="hero-actions">
            <button
              type="button"
              className="primary-link button-fill"
              onClick={() => openQuickAddWithName('')}
            >
              ＋ 新增待分類物品
            </button>
            <button
              type="button"
              className={`ghost-button${hasActiveFilters ? ' is-emphasized' : ''}`}
              onClick={clearFilters}
              disabled={!hasActiveFilters}
            >
              清空篩選
            </button>
          </div>
        </div>
        <div className="hero-panel">
          <h2>使用重點</h2>
          <ul>
            <li>位置改為選單式編輯，避免打錯字。</li>
            <li>{accessStateText}</li>
            <li>{lastUpdated ? `最近同步：${new Date(lastUpdated).toLocaleString()}` : '尚未取得同步時間。'}</li>
          </ul>
        </div>
      </section>

      <section className="control-panel">
        <label className="search-box">
          <span>搜尋框</span>
          <div className="search-input-wrap">
            <input
              ref={searchInputRef}
              value={query}
              onChange={handleQueryChange}
              className={query ? 'has-value' : undefined}
              placeholder="搜尋物品、區域、櫃位、標籤，例如：驗電筆 書房"
              aria-label="搜尋物品"
            />
            {query ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => setQuery('')}
                aria-label="清除搜尋關鍵字"
              >
                ×
              </button>
            ) : (
              <span className="search-shortcut" aria-hidden="true">
                /
              </span>
            )}
          </div>
        </label>

        <p className="filter-hint">篩選器會依區域、位置、大類、子類逐步收斂，切換上層時下層會自動重置。</p>

        <div className="filter-grid">
          <label>
            <span>區域</span>
            <select value={selectedArea} onChange={handleAreaChange}>
              {areas.map((area: string) => (
                <option key={area} value={area}>
                  {area}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>位置</span>
            <select value={selectedLocation} onChange={handleLocationChange}>
              {locations.map((location: string) => (
                <option key={location} value={location}>
                  {location}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>大類</span>
            <select value={selectedParent} onChange={handleParentChange}>
              {parentLabels.map((parentLabel: string) => (
                <option key={parentLabel} value={parentLabel}>
                  {parentLabel}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>子類</span>
            <select value={selectedChild} onChange={handleChildChange}>
              {childLabels.map((childLabel: string) => (
                <option key={childLabel} value={childLabel}>
                  {childLabel}
                </option>
              ))}
            </select>
          </label>
        </div>

        {hasActiveFilters ? (
          <div className="filter-chips" role="group" aria-label="目前套用的篩選條件">
            <span className="filter-chips-label">目前篩選</span>
            {activeFilters.map((chip) => (
              <button key={chip.key} type="button" className="filter-chip" onClick={chip.onRemove}>
                {chip.label}
                <span className="filter-chip-remove" aria-hidden="true">
                  ×
                </span>
                <span className="visually-hidden">移除此條件</span>
              </button>
            ))}
            <button type="button" className="filter-reset-all" onClick={clearFilters}>
              重設全部
            </button>
          </div>
        ) : null}

        <div className="suggestions">
          {suggestionKeywords.map((keyword) => (
            <button key={keyword} type="button" onClick={() => setQuery(keyword)}>
              {keyword}
            </button>
          ))}
        </div>
      </section>

      <section className="view-tabs" role="tablist" aria-label="檢視範圍">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'all'}
          className={`tab-button${activeTab === 'all' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('all')}
        >
          全部
          <span className="tab-count">{filteredItems.length + filteredStagingItems.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'active'}
          className={`tab-button${activeTab === 'active' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('active')}
        >
          正式收納
          <span className="tab-count">{filteredItems.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'staging'}
          className={`tab-button${activeTab === 'staging' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('staging')}
        >
          暫存區
          <span className="tab-count">{filteredStagingItems.length}</span>
        </button>
      </section>

      {isLoading ? (
        <section className="stats-grid" aria-busy="true" aria-live="polite">
          <div className="skeleton-block skeleton-stat" />
          <div className="skeleton-block skeleton-stat" />
          <div className="skeleton-block skeleton-stat" />
          <div className="skeleton-block skeleton-stat" />
        </section>
      ) : (
        <section className="stats-grid">
          {stats.map((stat: Stat) => (
            <article key={stat.label} className="stat-card">
              <span>{stat.label}</span>
              <strong>{stat.value}</strong>
            </article>
          ))}
        </section>
      )}

      <section className="content-grid">
        <aside className="sidebar">
          <div className="panel">
            <div className="panel-heading">
              <h2>新增待分類</h2>
              <span>{stagingItems.length} 件待歸類</span>
            </div>
            <div className="auth-card">
              <p>把新東西的名字寫下來，直接丟進暫存區，等累積一批再交給 LLM。</p>
              <button
                type="button"
                className="primary-link button-fill"
                onClick={() => openQuickAddWithName('')}
              >
                ＋ 加入待分類
              </button>
            </div>
          </div>

          <div className="panel">
            <div className="panel-heading">
              <h2>LLM 覆核</h2>
              <span>{promptSummary ? `${promptSummary.stagingCount} 件暫存` : '一鍵複製'}</span>
            </div>
            <div className="auth-card">
              <p>匯出目前結構與暫存區，貼給 LLM 模型做評分與位置建議。</p>
              <div className="stack-buttons">
                <button type="button" onClick={() => void copyReviewPrompt()}>
                  複製完整覆核提示詞
                </button>
              </div>
              {promptSummary ? (
                <p className="subtle-text">
                  正式收納 {promptSummary.activeCount} 件，暫存 {promptSummary.stagingCount} 件，區域 {promptSummary.areas} 個，位置 {promptSummary.locations} 個。
                </p>
              ) : null}
            </div>
          </div>

          <div className="panel">
            <div className="panel-heading">
              <h2>{isReadOnly ? '唯讀模式' : isLoggedIn ? '編輯模式' : '解鎖編輯'}</h2>
              <span>{isReadOnly ? '唯讀' : isLoggedIn ? '已解鎖' : '鎖定中'}</span>
            </div>
            {isReadOnly ? (
              <div className="auth-card">
                <p>{syncStatusText}</p>
                <p className="subtle-text">完成共享資料庫設定後，這裡就會開放共同編輯與跨裝置同步。</p>
              </div>
            ) : isLoggedIn ? (
              <div className="auth-card">
                <p>{syncStatusText}</p>
                <div className="stack-buttons">
                  <button type="button" onClick={() => startCreate('active')}>
                    新增正式物品
                  </button>
                  <button type="button" onClick={() => void loadItems(false)}>
                    立即同步
                  </button>
                  <button type="button" className="danger-soft" onClick={handleLogout}>
                    回到唯讀模式
                  </button>
                </div>
              </div>
            ) : (
              <form className="auth-card" onSubmit={handleLogin}>
                <label className="search-box">
                  <span>共享密碼</span>
                  <input
                    ref={loginInputRef}
                    type="password"
                    value={password}
                    onChange={handlePasswordChange}
                    placeholder="輸入共享密碼"
                    autoComplete="current-password"
                  />
                </label>
                <button type="submit" className="primary-link button-fill">
                  解鎖編輯模式
                </button>
                <p className="subtle-text">{syncStatusText}</p>
                {authError ? (
                  <p className="error-text" role="alert">
                    {authError}
                  </p>
                ) : null}
              </form>
            )}
          </div>

          <div className="panel">
            <div className="panel-heading">
              <h2>區域捷徑</h2>
              <span>{areaCards.length} 區</span>
            </div>
            <div className="area-list">
              {areaCards.map(({ area, count }) => (
                <button
                  key={area}
                  type="button"
                  className={area === selectedArea ? 'active' : ''}
                  onClick={() => {
                    setSelectedArea(area)
                    setSelectedLocation('全部位置')
                    setSelectedParent('全部大類')
                    setSelectedChild('全部子類')
                    // The area shortcuts describe the curated inventory,
                    // so jump back to the matching panel.
                    if (activeTab === 'staging') {
                      setActiveTab('active')
                    }
                  }}
                >
                  <span>{area}</span>
                  <strong>{count}</strong>
                </button>
              ))}
            </div>
          </div>

          <div className="panel">
            <div className="panel-heading">
              <h2>工作流</h2>
              <span>LLM 協作</span>
            </div>
            <ul className="idea-list">
              {workflowIdeas.map((idea) => (
                <li key={idea}>{idea}</li>
              ))}
            </ul>
          </div>
        </aside>

        <section className="workspace-column">
          {feedback ? (
            <div
              className={`status-banner is-${feedback.tone}`}
              role={feedback.tone === 'error' ? 'alert' : 'status'}
              aria-live="polite"
            >
              <span className="status-banner-icon" aria-hidden="true">
                {feedbackIcon[feedback.tone]}
              </span>
              <span className="status-banner-text">{feedback.text}</span>
              <button
                type="button"
                className="status-banner-close"
                onClick={() => setFeedback(null)}
                aria-label="關閉提示"
              >
                ×
              </button>
            </div>
          ) : null}

          {isLoading ? (
            <section className="results-panel" aria-busy="true" aria-live="polite">
              <div className="panel-heading">
                <h2>載入中</h2>
                <span>正在取得收納資料</span>
              </div>
              <div className="skeleton" aria-hidden="true">
                <div className="skeleton-block skeleton-card" />
                <div className="skeleton-block skeleton-card is-short" />
                <div className="skeleton-block skeleton-card" />
                <div className="skeleton-block skeleton-card is-short" />
              </div>
            </section>
          ) : null}

          {loadError ? (
            <section className="results-panel">
              <div className="empty-state is-error">
                <h3>資料載入失敗</h3>
                <p>{loadError}</p>
                <button type="button" onClick={() => void loadItems(true)}>
                  重新載入
                </button>
              </div>
            </section>
          ) : null}

          {showActivePanel && !isLoading && !loadError ? (
            <section className="results-panel">
              <div className="panel-heading">
                <h2>正式收納</h2>
                <span>{filteredItems.length} 筆</span>
              </div>

              {filteredItems.length === 0 ? (
                <div className="empty-state">
                  {hasActiveFilters ? (
                    <>
                      <h3>找不到符合條件的正式收納物品</h3>
                      <p>
                        {trimmedQuery && filteredStagingItems.length > 0
                          ? `暫存區已有 ${filteredStagingItems.length} 筆符合「${trimmedQuery}」的待分類物品。`
                          : trimmedQuery && hasFacetFilters
                            ? '目前同時套用了區域或分類篩選，可先清除篩選再確認，或直接加入待分類。'
                            : '可以移除部分篩選條件，或直接將找不到的小物先放進暫存區。'}
                      </p>
                      <div className="empty-state-actions">
                        {trimmedQuery ? (
                          <button
                            type="button"
                            className="primary-link button-fill"
                            onClick={() => openQuickAddWithName(trimmedQuery)}
                          >
                            ＋ 將「{trimmedQuery}」加入待分類
                          </button>
                        ) : null}
                        <button type="button" className="ghost-button" onClick={clearFilters}>
                          清除全部篩選
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <h3>目前沒有正式收納的物品</h3>
                      <p>正式收納代表已完成分類與定位的物品。你可以先將待分類物品放進暫存區，等整批分類後再收納。</p>
                      <button type="button" onClick={() => openQuickAddWithName('')}>
                        ＋ 新增待分類物品
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <div className="results-list">
                  {filteredItems.map((item: EnrichedItem) => (
                    <article key={item.id} className="result-card">
                      <div className="result-header">
                        <div>
                          <h3>{highlightText(item.name, query)}</h3>
                          <p>{highlightText(item.path, query)}</p>
                        </div>
                        <div className="card-actions">
                          <button type="button" className="copy-button" onClick={() => void handleCopyPath(item)}>
                            {copiedId === item.id ? '已複製' : '複製路徑'}
                          </button>
                          {isLoggedIn && !isReadOnly ? (
                            <>
                              <button type="button" className="ghost-inline" onClick={() => startQuickMove(item)}>
                                {quickMoveItemId === item.id ? '收起移動' : '快速移動'}
                              </button>
                              <button type="button" className="ghost-inline" onClick={() => startEdit(item)}>
                                編輯
                              </button>
                              <button type="button" className="danger-inline" onClick={() => setDeleteTarget(item)}>
                                刪除
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>

                    <div className="tag-row">
                      <span>{item.area}</span>
                      <span>{item.location}</span>
                      <span>{item.parentLabel}</span>
                      <span>{item.childLabel}</span>
                    </div>

                    {item.aliases.length > 0 ? (
                      <p className="alias-line">
                        <strong>別名：</strong>
                        {highlightText(item.aliases.join('、'), query)}
                      </p>
                    ) : null}

                    <p className="reason">
                      <strong>放置理由：</strong>
                      {highlightText(item.reason, query)}
                    </p>

                    <div className="result-actions">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedArea(item.area)
                          setSelectedLocation('全部位置')
                          setSelectedParent('全部大類')
                          setSelectedChild('全部子類')
                        }}
                      >
                        只看此區域
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedArea(item.area)
                          setSelectedLocation(item.location)
                          setSelectedParent('全部大類')
                          setSelectedChild('全部子類')
                        }}
                      >
                        只看此位置
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedArea(item.area)
                          setSelectedLocation(item.location)
                          setSelectedParent(item.parentLabel)
                          setSelectedChild('全部子類')
                        }}
                      >
                        只看此大類
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedArea(item.area)
                          setSelectedLocation(item.location)
                          setSelectedParent(item.parentLabel)
                          setSelectedChild(item.childLabel)
                        }}
                      >
                        只看此子類
                      </button>
                    </div>

                    {isLoggedIn && quickMoveItemId === item.id ? (
                      <div className="quick-move-panel">
                        <div className="quick-move-heading">
                          <strong>快速移動</strong>
                          <span>只改位置層級，不進完整編輯器。</span>
                        </div>
                        <div className="quick-move-grid">
                          <label>
                            <span>區域</span>
                            <select value={quickMoveDraft.area} onChange={handleQuickMovePlacementChange('area')}>
                              <option value="">請選擇區域</option>
                              {quickMoveAreaOptions.map((area) => (
                                <option key={area} value={area}>
                                  {area}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>位置</span>
                            <select value={quickMoveDraft.location} onChange={handleQuickMovePlacementChange('location')}>
                              <option value="">請選擇位置</option>
                              {quickMoveLocationOptions.map((location) => (
                                <option key={location} value={location}>
                                  {location}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>大類</span>
                            <select
                              value={quickMoveDraft.parentLabel}
                              onChange={handleQuickMovePlacementChange('parentLabel')}
                            >
                              <option value="">請選擇大類</option>
                              {quickMoveParentOptions.map((parentLabel) => (
                                <option key={parentLabel} value={parentLabel}>
                                  {parentLabel}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>子類</span>
                            <select
                              value={quickMoveDraft.childLabel}
                              onChange={handleQuickMovePlacementChange('childLabel')}
                            >
                              <option value="">請選擇子類</option>
                              {quickMoveChildOptions.map((childLabel) => (
                                <option key={childLabel} value={childLabel}>
                                  {childLabel}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="quick-move-actions">
                          <button type="button" onClick={() => void saveQuickMove(item, 'active')} disabled={isSaving}>
                            {isSaving ? '儲存中...' : '儲存搬移'}
                          </button>
                          <button type="button" className="ghost-inline" onClick={cancelQuickMove} disabled={isSaving}>
                            取消
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
            </section>
          ) : null}

          {showStagingPanel && !isLoading && !loadError ? (
            <section className="results-panel staging-panel">
              <div className="panel-heading">
                <h2>暫存區</h2>
                <span>{filteredStagingItems.length} 筆待決定</span>
              </div>

              {filteredStagingItems.length === 0 ? (
                <div className="empty-state">
                  <h3>{stagingItems.length === 0 ? '暫存區目前是空的' : '找不到符合條件的待分類物品'}</h3>
                  <p>
                    {stagingItems.length === 0
                      ? '新進物品先放這裡，累積一批再用覆核提示詞交給 LLM 決定位置。'
                      : '移除部分篩選條件，或直接新增一件待分類物品。'}
                  </p>
                  {stagingItems.length === 0 && !trimmedQuery ? (
                    <button
                      type="button"
                      onClick={() => openQuickAddWithName('')}
                    >
                      ＋ 新增待分類物品
                    </button>
                  ) : (
                    <div className="empty-state-actions">
                      {trimmedQuery ? (
                        <button
                          type="button"
                          className="primary-link button-fill"
                          onClick={() => openQuickAddWithName(trimmedQuery)}
                        >
                          ＋ 將「{trimmedQuery}」加入待分類
                        </button>
                      ) : null}
                      {hasActiveFilters ? (
                        <button type="button" className="ghost-button" onClick={clearFilters}>
                          清除全部篩選
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : (
                <div className="results-list">
                  {filteredStagingItems.map((item: EnrichedItem) => (
                    <article key={item.id} className="result-card staging-card">
                      <div className="result-header">
                        <div>
                          <h3>{highlightText(item.name, query)}</h3>
                          <p>{highlightText(item.path, query)}</p>
                        </div>
                        <div className="card-actions">
                          <button type="button" className="copy-button" onClick={() => void copyStagingItemPrompt(item)}>
                            複製提問片段
                          </button>
                          {isLoggedIn && !isReadOnly ? (
                            <>
                              <button type="button" className="ghost-inline" onClick={() => startQuickMove(item)}>
                                {quickMoveItemId === item.id ? '收起定位' : '快速定位'}
                              </button>
                              <button type="button" className="ghost-inline" onClick={() => startEdit(item)}>
                                編輯暫存
                              </button>
                              <button type="button" className="ghost-inline" onClick={() => void promoteStagingItem(item)}>
                                直接歸檔
                              </button>
                              <button type="button" className="danger-inline" onClick={() => setDeleteTarget(item)}>
                                刪除
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>

                    <div className="tag-row">
                      <span>暫存區</span>
                      {item.area ? <span>候選區域：{item.area}</span> : null}
                      {item.location ? <span>候選位置：{item.location}</span> : null}
                    </div>

                    {item.aliases.length > 0 ? (
                      <p className="alias-line">
                        <strong>別名：</strong>
                        {highlightText(item.aliases.join('、'), query)}
                      </p>
                    ) : null}

                    <p className="reason">
                      <strong>暫存說明：</strong>
                      {item.stagingNote ? highlightText(item.stagingNote, query) : '尚未填寫'}
                    </p>
                    <p className="reason">
                      <strong>LLM 建議：</strong>
                      {item.llmSuggestion ? highlightText(item.llmSuggestion, query) : '尚未填寫'}
                    </p>
                    <p className="reason">
                      <strong>背景備註：</strong>
                      {item.reason ? highlightText(item.reason, query) : '尚未填寫'}
                    </p>

                    {isLoggedIn && quickMoveItemId === item.id ? (
                      <div className="quick-move-panel">
                        <div className="quick-move-heading">
                          <strong>快速定位</strong>
                          <span>先存候選位置，或直接定位後歸檔。</span>
                        </div>
                        <div className="quick-move-grid">
                          <label>
                            <span>區域</span>
                            <select value={quickMoveDraft.area} onChange={handleQuickMovePlacementChange('area')}>
                              <option value="">尚未決定</option>
                              {quickMoveAreaOptions.map((area) => (
                                <option key={area} value={area}>
                                  {area}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>位置</span>
                            <select value={quickMoveDraft.location} onChange={handleQuickMovePlacementChange('location')}>
                              <option value="">尚未決定</option>
                              {quickMoveLocationOptions.map((location) => (
                                <option key={location} value={location}>
                                  {location}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>大類</span>
                            <select
                              value={quickMoveDraft.parentLabel}
                              onChange={handleQuickMovePlacementChange('parentLabel')}
                            >
                              <option value="">尚未決定</option>
                              {quickMoveParentOptions.map((parentLabel) => (
                                <option key={parentLabel} value={parentLabel}>
                                  {parentLabel}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>子類</span>
                            <select
                              value={quickMoveDraft.childLabel}
                              onChange={handleQuickMovePlacementChange('childLabel')}
                            >
                              <option value="">尚未決定</option>
                              {quickMoveChildOptions.map((childLabel) => (
                                <option key={childLabel} value={childLabel}>
                                  {childLabel}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="quick-move-actions">
                          <button type="button" onClick={() => void saveQuickMove(item, 'staging')} disabled={isSaving}>
                            {isSaving ? '儲存中...' : '儲存候選'}
                          </button>
                          <button type="button" onClick={() => void saveQuickMove(item, 'active')} disabled={isSaving}>
                            {isSaving ? '儲存中...' : '定位後歸檔'}
                          </button>
                          <button type="button" className="ghost-inline" onClick={cancelQuickMove} disabled={isSaving}>
                            取消
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
            </section>
          ) : null}
        </section>
      </section>

      {hasEditor && !isReadOnly ? (
        <div className="quick-add-overlay" onClick={cancelEdit}>
          <div
            className="editor-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="editor-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="quick-add-header">
              <div>
                <h2 id="editor-modal-title">{editorMode === 'edit' ? '編輯物品' : '新增物品'}</h2>
                <p className="quick-add-hint">
                  {draft.status === 'staging' ? '暫存模式' : '正式歸檔模式'} · 位置欄位改用現有收納層級選單，降低輸入誤差。
                </p>
              </div>
              <button
                type="button"
                className="quick-add-close"
                onClick={cancelEdit}
                aria-label="關閉編輯視窗"
              >
                ×
              </button>
            </div>

            {Object.keys(formErrors).length > 0 ? (
              <p className="field-error" role="alert">
                有欄位尚未完成，請依標示修正後再儲存。
              </p>
            ) : null}

            <div className="editor-grid">
              <label className={formErrors.name ? 'has-error' : ''}>
                <span>物品名稱</span>
                <input
                  ref={editorNameInputRef}
                  value={draft.name}
                  onChange={handleDraftChange('name')}
                  aria-invalid={Boolean(formErrors.name)}
                  aria-describedby={formErrors.name ? 'editor-name-error' : undefined}
                  placeholder="例如：備用延長線"
                />
                {formErrors.name ? (
                  <p className="field-error" id="editor-name-error">
                    {formErrors.name}
                  </p>
                ) : null}
              </label>
              <label>
                <span>狀態</span>
                <select value={draft.status} onChange={handlePlacementChange('status')}>
                  <option value="active">正式收納</option>
                  <option value="staging">暫存區</option>
                </select>
              </label>
              <label className={formErrors.area ? 'has-error' : ''}>
                <span>區域</span>
                <select
                  value={draft.area}
                  onChange={handlePlacementChange('area')}
                  aria-invalid={Boolean(formErrors.area)}
                  aria-describedby={formErrors.area ? 'editor-area-error' : undefined}
                >
                  <option value="">{draft.status === 'staging' ? '尚未決定' : '請選擇區域'}</option>
                  {draftAreaOptions.map((area) => (
                    <option key={area} value={area}>
                      {area}
                    </option>
                  ))}
                </select>
                {formErrors.area ? (
                  <p className="field-error" id="editor-area-error">
                    {formErrors.area}
                  </p>
                ) : null}
              </label>
              <label className={formErrors.location ? 'has-error' : ''}>
                <span>位置</span>
                <select
                  value={draft.location}
                  onChange={handlePlacementChange('location')}
                  aria-invalid={Boolean(formErrors.location)}
                  aria-describedby={formErrors.location ? 'editor-location-error' : undefined}
                >
                  <option value="">{draft.status === 'staging' ? '尚未決定' : '請選擇位置'}</option>
                  {draftLocationOptions.map((location) => (
                    <option key={location} value={location}>
                      {location}
                    </option>
                  ))}
                </select>
                {formErrors.location ? (
                  <p className="field-error" id="editor-location-error">
                    {formErrors.location}
                  </p>
                ) : null}
              </label>
              <label className={formErrors.parentLabel ? 'has-error' : ''}>
                <span>大類</span>
                <select
                  value={draft.parentLabel}
                  onChange={handlePlacementChange('parentLabel')}
                  aria-invalid={Boolean(formErrors.parentLabel)}
                  aria-describedby={formErrors.parentLabel ? 'editor-parent-error' : undefined}
                >
                  <option value="">{draft.status === 'staging' ? '尚未決定' : '請選擇大類'}</option>
                  {draftParentOptions.map((parentLabel) => (
                    <option key={parentLabel} value={parentLabel}>
                      {parentLabel}
                    </option>
                  ))}
                </select>
                {formErrors.parentLabel ? (
                  <p className="field-error" id="editor-parent-error">
                    {formErrors.parentLabel}
                  </p>
                ) : null}
              </label>
              <label className={formErrors.childLabel ? 'has-error' : ''}>
                <span>子類</span>
                <select
                  value={draft.childLabel}
                  onChange={handlePlacementChange('childLabel')}
                  aria-invalid={Boolean(formErrors.childLabel)}
                  aria-describedby={formErrors.childLabel ? 'editor-child-error' : undefined}
                >
                  <option value="">{draft.status === 'staging' ? '尚未決定' : '請選擇子類'}</option>
                  {draftChildOptions.map((childLabel) => (
                    <option key={childLabel} value={childLabel}>
                      {childLabel}
                    </option>
                  ))}
                </select>
                {formErrors.childLabel ? (
                  <p className="field-error" id="editor-child-error">
                    {formErrors.childLabel}
                  </p>
                ) : null}
              </label>
              <label>
                <span>別名</span>
                <input
                  value={draft.aliasesText}
                  onChange={handleDraftChange('aliasesText')}
                  placeholder="用逗號分隔"
                />
              </label>
              <label>
                <span>標籤</span>
                <input
                  value={draft.tagsText}
                  onChange={handleDraftChange('tagsText')}
                  placeholder="用逗號分隔"
                />
              </label>
              <label className="full-width">
                <span>放置理由</span>
                <textarea rows={3} value={draft.reason} onChange={handleDraftChange('reason')} />
              </label>
              <label className="full-width">
                <span>暫存說明</span>
                <textarea
                  rows={2}
                  value={draft.stagingNote}
                  onChange={handleDraftChange('stagingNote')}
                  placeholder="例如：新買未決定、低頻工具、怕潮、可能靠近電腦桌使用"
                />
              </label>
              <label className="full-width">
                <span>LLM 建議</span>
                <textarea
                  rows={3}
                  value={draft.llmSuggestion}
                  onChange={handleDraftChange('llmSuggestion')}
                  placeholder="把 LLM 給你的建議貼在這裡，之後可以再決定是否歸檔"
                />
              </label>
            </div>

            <div className="editor-modal-actions">
              <button type="button" className="ghost-button" onClick={cancelEdit} disabled={isSaving}>
                取消編輯
              </button>
              <button
                type="button"
                className="ghost-button"
                onClick={() => void saveDraft(draft.status === 'staging' ? 'active' : 'staging')}
                disabled={isSaving}
              >
                {draft.status === 'staging' ? '改存為正式歸檔' : '改存為暫存'}
              </button>
              <button
                type="button"
                className="primary-link button-fill"
                onClick={() => void saveDraft(draft.status)}
                disabled={isSaving}
              >
                {isSaving ? '儲存中...' : draft.status === 'staging' ? '儲存到暫存區' : '儲存正式歸檔'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {quickAddOpen ? (
        <div
          className="quick-add-overlay"
          onClick={() => {
            setQuickAddOpen(false)
            setQuickAddError('')
          }}
        >
          <div
            className="quick-add-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="quick-add-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="quick-add-header">
              <h2 id="quick-add-title">新增待分類物品</h2>
              <button
                type="button"
                className="quick-add-close"
                onClick={() => {
                  setQuickAddOpen(false)
                  setQuickAddError('')
                }}
                aria-label="關閉新增視窗"
              >
                ×
              </button>
            </div>
            <p className="quick-add-hint">填完名字就會直接進暫存區，其餘欄位交給 LLM 決定。</p>

            {isReadOnly ? (
              <p className="quick-add-readonly-note">
                目前為唯讀展示模式，無法新增物品。完成共享資料庫設定後即可加入待分類清單。
              </p>
            ) : null}

            {!isReadOnly && quickAddDuplicateMatches.length > 0 ? (
              <div className="quick-add-duplicate-note" role="status">
                <strong>注意：清單內已有相同名稱</strong>
                <ul>
                  {quickAddDuplicateMatches.map((match) => (
                    <li key={match.id}>
                      {match.name}（{match.path}）
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="quick-add-body">
              <label className={`quick-add-name-label${quickAddError ? ' has-error' : ''}`}>
                <span>物品名稱</span>
                <input
                  ref={quickAddInputRef}
                  value={quickAddName}
                  onChange={(e) => {
                    setQuickAddName(e.target.value)
                    if (quickAddError) {
                      setQuickAddError('')
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && !isSaving) {
                      e.preventDefault()
                      void submitQuickAdd()
                    }
                  }}
                  placeholder="例如：備用延長線、故障電扇"
                  aria-invalid={Boolean(quickAddError)}
                  aria-describedby={quickAddError ? 'quick-add-error' : undefined}
                  disabled={isReadOnly}
                />
              </label>
              <label className="quick-add-note-label">
                <span>備註（選填）</span>
                <textarea
                  value={quickAddNote}
                  onChange={(e) => setQuickAddNote(e.target.value)}
                  placeholder="用途、使用頻率、特殊注意事項"
                  rows={2}
                  disabled={isReadOnly}
                />
              </label>
              {quickAddError ? (
                <p className="field-error" id="quick-add-error" role="alert">
                  {quickAddError}
                </p>
              ) : null}
            </div>
            <div className="quick-add-actions">
              <button
                type="button"
                className="primary-link button-fill"
                onClick={() => void submitQuickAdd()}
                disabled={isSaving || isReadOnly}
              >
                {isSaving ? '加入中...' : '加入暫存區'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deleteTarget ? (
        <div className="quick-add-overlay" onClick={() => setDeleteTarget(null)}>
          <div
            ref={deleteConfirmRef}
            className="delete-confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-confirm-title"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="delete-confirm-title">確認刪除</h2>
            <p className="delete-confirm-body">
              這項操作無法復原，該物品會從共享清單中移除。
              <span className="delete-confirm-target">{deleteTarget.name}</span>
            </p>
            <div className="delete-confirm-actions">
              <button type="button" ref={deleteCancelRef} onClick={() => setDeleteTarget(null)} disabled={isSaving}>
                取消
              </button>
              <button
                type="button"
                className="delete-confirm-submit"
                onClick={() => void deleteItem(deleteTarget)}
                disabled={isSaving}
              >
                {isSaving ? '刪除中...' : '確認刪除'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <button
        type="button"
        className="fab"
        onClick={() => openQuickAddWithName('')}
        aria-label="新增待分類物品"
      >
        +
      </button>

      <footer className="app-footer">
        <p className="subtle-text">
          原始資料來源：
          <a href={sourceUrl} target="_blank" rel="noreferrer">
            查看原始清單
          </a>
        </p>
      </footer>
    </main>
  )
}

export default App
