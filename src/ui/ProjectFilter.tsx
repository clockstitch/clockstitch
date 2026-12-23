import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { matchesName, searchWords } from '../entry-search';
import type { Project } from '../model';

// Shorter lists are easier to scan than to filter.
const minimum = 10;

export function useProjectFilter(projects: Project[]) {
  const [text, setText] = useState('');
  const shown = projects.length > minimum;
  // A hidden filter must not come back later with old text.
  if (!shown && text) setText('');
  const active = shown && !!text.trim();
  const matches = useMemo(() => {
    if (!active) return projects;
    const words = searchWords(text);
    return projects.filter((p) => matchesName(p.name, words));
  }, [projects, active, text]);
  return { text, setText, shown, active, matches };
}
export function ProjectFilter({
  filter,
  onEnter,
}: {
  filter: ReturnType<typeof useProjectFilter>;
  onEnter?: () => void;
}) {
  if (!filter.shown) return null;
  return (
    <div className="search-field project-filter">
      <Search aria-hidden />
      <input
        type="text"
        aria-label="Filter projects"
        placeholder="Filter projects"
        autoComplete="off"
        maxLength={64}
        value={filter.text}
        onChange={(e) => filter.setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && filter.text) {
            e.preventDefault();
            e.stopPropagation();
            filter.setText('');
          } else if (e.key === 'Enter' && onEnter) {
            e.preventDefault();
            onEnter();
          }
        }}
      />
    </div>
  );
}
