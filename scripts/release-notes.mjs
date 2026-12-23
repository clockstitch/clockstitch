// Use the matched release section from the tested commit. Do not publish
// roadmap text, other versions or notes from the working directory.
export function releaseChanges(changelog, version) {
  const sections = changelog
    .replace(/\r\n/g, '\n')
    .split(/^##[ \t]+/m)
    .slice(1);
  const matches = sections.filter((section) => {
    const heading = section.split('\n', 1)[0].trim();
    return (
      heading === version ||
      heading === '[' + version + ']' ||
      (heading.startsWith('[' + version + '](') && heading.includes(')'))
    );
  });
  const body = matches[0]?.split('\n').slice(1).join('\n').trim();
  if (matches.length !== 1 || !body)
    throw Error('Expected one non-empty CHANGELOG.md section for ' + version + '.');
  return body;
}

export const unreleased = (changelog) =>
  changelog
    .split(/^## /m)
    .find((section) => /^Unreleased[ \t]*\n/.test(section))
    ?.split('\n')
    .slice(1)
    .join('\n')
    .trim() ?? '';

// Identify new bullets within each heading. A heading can recur across releases
// even though the source changelog on main never gets a version-bump commit.
export function unpublishedNotes(current, previous) {
  const consumed = new Set(previous.split('\n'));
  return current.split(/^(?=### )/m).flatMap((section) => {
    const lines = section.split('\n');
    const heading = lines[0].startsWith('### ') ? lines.shift() : '';
    const body = lines
      .filter((line) => !consumed.has(line) || !line.trim())
      .join('\n')
      .trim();
    return body ? [heading ? heading + '\n\n' + body : body] : [];
  });
}

export function pendingChanges(current, previous, subjects, compare) {
  const blocks = unpublishedNotes(current, previous);
  const covered = new Set(blocks.join('\n').match(/\(#\d+\)/g));
  // Use the squash subject as plain text when there's no editorial note for a PR.
  const other = subjects.filter((subject) => !covered.has(subject.match(/\(#\d+\)$/)?.[0]));
  if (other.length) {
    const items = other
      .slice(0, 10)
      .map(
        (subject) =>
          '- ' + subject.slice(0, 240).replace(/[&<>@*_`[\]\\]/g, (c) => '&#' + c.charCodeAt(0) + ';'),
      );
    blocks.push((blocks.length ? '### Other changes' : '### Changes') + '\n\n' + items.join('\n'));
  }
  if (!blocks.length) blocks.push('Updated the Clockstitch installers and signed update information.');
  blocks.push('[View all changes on GitHub](' + compare + ')');
  return blocks.join('\n\n');
}
