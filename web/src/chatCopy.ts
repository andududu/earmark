export function clipSelectionTo(column: Node, selection: Selection): boolean {
    if (selection.rangeCount !== 1 || selection.isCollapsed || !selection.anchorNode || !column.contains(selection.anchorNode))
        return false;
    const range = selection.getRangeAt(0);
    const startIn = column.contains(range.startContainer), endIn = column.contains(range.endContainer);
    if (startIn && endIn)
        return false;
    const clipped = range.cloneRange();
    if (!startIn)
        clipped.setStart(column, 0);
    if (!endIn)
        clipped.setEnd(column, column.childNodes.length);
    selection.removeAllRanges();
    selection.addRange(clipped);
    return true;
}
