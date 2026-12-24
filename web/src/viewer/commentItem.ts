// The item of the comment a thread card shows, by the comment's key; none when the card doesn't show it.
export function commentItem(card: Element, key: string | undefined): HTMLElement | undefined {
  return [...card.querySelectorAll<HTMLElement>(':scope > .comments > li.comment')].find((li) => li.dataset.key === key);
}
