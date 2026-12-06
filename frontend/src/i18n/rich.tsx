import { Fragment, type ReactNode } from 'react';
import { t } from './index';

/**
 * Translate a whole sentence that contains links or other elements. Write the English sentence with {slot} markers
 * and pass the elements for each slot, e.g. tr("See the {terms} and {privacy}.", { terms: <Link…/>, privacy: <Link…/> }).
 * Each language can then put the links where its own word order needs them.
 */
export function tr(text: string, slots: Record<string, ReactNode>): ReactNode {
  return t(text).split(/(\{\w+\})/).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return <Fragment key={i}>{m && m[1] in slots ? slots[m[1]] : part}</Fragment>;
  });
}
