"use client";

import React from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

interface SortableCardProps {
  id: string;
  disabled?: boolean;
  style?: React.CSSProperties;
  className?: string;
  children: React.ReactNode;
}

export function SortableCard({
  id,
  disabled = false,
  style,
  className,
  children,
}: SortableCardProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });

  const combinedStyle: React.CSSProperties = {
    ...style,
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.7 : 1,
    zIndex: isDragging ? 50 : undefined,
    position: isDragging ? "relative" : undefined,
  };

  return (
    <div ref={setNodeRef} style={combinedStyle} className={className}>
      {!disabled && (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          aria-label="Arrastar para reordenar"
          style={{ touchAction: "none", userSelect: "none", WebkitUserSelect: "none" }}
          className="shrink-0 self-center -ml-1 pr-1 py-2 text-slate-500/70 hover:text-slate-800 cursor-grab active:cursor-grabbing text-lg leading-none"
        >
          ⠿
        </button>
      )}
      <div className="flex-1 min-w-0 flex items-start justify-between gap-2">
        {children}
      </div>
    </div>
  );
}
