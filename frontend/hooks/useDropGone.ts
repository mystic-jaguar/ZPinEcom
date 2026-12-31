import { Dispatch, SetStateAction, useEffect } from 'react';
import { dropGone, onGone } from '../utils/seenProducts';

/** Takes products that are gone from the shop out of a list on screen, the moment that is known. */
export function useDropGone<T>(setList: Dispatch<SetStateAction<T[]>>) {
    useEffect(() => onGone(() => setList(dropGone)), [setList]);
}
