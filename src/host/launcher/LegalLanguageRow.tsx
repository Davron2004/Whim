/**
 * LegalLanguageRow — the one-tap switch to the other legal language, as the Language row of the
 * first-run sheet, the AI features screen and the held-age message, under the screen's title and lead
 * (system.md §2.8: the title comes first; spec legal-text-localization "Legal text is French first on a
 * French-language phone, with an express choice of English"). Its value names the other language in
 * that language ("Continue in English" on a French screen).
 */
import React from 'react';
import { GroupedRow, GroupedSection, type GroupedSurface } from '../ui/GroupedList';
import { LEGAL_COPY } from './copy';
import { otherLegalLanguage, type LegalLanguage } from './legal-language';

export default function LegalLanguageRow({
  language,
  onChange,
  on,
}: Readonly<{ language: LegalLanguage; onChange: (language: LegalLanguage) => void; on?: GroupedSurface }>) {
  const copy = LEGAL_COPY[language];
  return (
    <GroupedSection on={on}>
      <GroupedRow title={copy.firstRunLanguage} trailing={{ kind: 'value', text: copy.legalLanguageSwitch }} onPress={() => onChange(otherLegalLanguage(language))} />
    </GroupedSection>
  );
}
