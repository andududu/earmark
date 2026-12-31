export const FOR_YOU_RELAY_TEXT = /^(?:\[For you #\d+\] )?Earmark relay: Owner answered /;
type Mail = {
    from_handle: string;
    body: string;
    for_you_relay?: number | null;
};
export const isForYouRelay = (m: Mail) => m.from_handle === "human" && (m.for_you_relay != null || FOR_YOU_RELAY_TEXT.test(m.body));
