'use client'

import { ChevronDown } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useContext, useState } from 'react'
import { cn } from '../../../lib/utils'
import { IntentPanelContext } from './intent-panel-context'

interface PanelSectionProps {
  title: string
  children: React.ReactNode
  defaultExpanded?: boolean
  className?: string
  /** Optional locale-independent section id for definition-generated intent rows. */
  sectionId?: string
}

export function PanelSection({
  title,
  children,
  defaultExpanded = true,
  className,
  sectionId,
}: PanelSectionProps) {
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)
  const intentPanel = useContext(IntentPanelContext)
  const generatedTopRow = sectionId ? intentPanel?.renderSectionTopRow?.(sectionId) : null

  return (
    <motion.div
      className={cn('flex shrink-0 flex-col overflow-hidden border-border border-b', className)}
      data-panel-section={sectionId ?? title}
      layout
      transition={{ type: 'spring', bounce: 0, duration: 0.4 }}
    >
      <motion.button
        className={cn(
          'group/section flex h-9 shrink-0 items-center justify-between px-3 transition-colors duration-200',
          isExpanded ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
        )}
        layout="position"
        onClick={() => setIsExpanded(!isExpanded)}
        type="button"
      >
        <span className="truncate font-medium text-[13px]">{title}</span>
        <ChevronDown
          className={cn(
            'size-3.5 transition-transform duration-200',
            isExpanded ? 'rotate-180' : 'rotate-0',
            isExpanded ? 'text-foreground' : 'opacity-0 group-hover/section:opacity-100',
          )}
        />
      </motion.button>

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            animate={{ height: 'auto', opacity: 1 }}
            className="overflow-hidden"
            exit={{ height: 0, opacity: 0 }}
            initial={{ height: 0, opacity: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.4 }}
          >
            <div className="flex flex-col gap-1.5 p-3 pt-2" data-panel-section-body>
              {generatedTopRow}
              {children}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
