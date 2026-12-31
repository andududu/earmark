export const CHARSETS = {
    lower: 'abcdefghijklmnopqrstuvwxyz',
    upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    digits: '0123456789',
    symbols: '!#$%&*+-=?@^_~.,:;',
} as const;
export type CharClass = keyof typeof CHARSETS;
export function randomBelow(n: number): number {
    if (!Number.isSafeInteger(n) || n < 1 || n > 2 ** 32)
        throw new RangeError('randomBelow needs 1..2^32');
    const limit = Math.floor(2 ** 32 / n) * n, buf = new Uint32Array(1);
    for (;;) {
        crypto.getRandomValues(buf);
        if (buf[0] < limit)
            return buf[0] % n;
    }
}
export function generatePassword(length: number, classes: CharClass[]): string {
    const chosen = [...new Set(classes)];
    if (!chosen.length)
        throw new RangeError('Choose at least one kind of character.');
    if (length < chosen.length)
        throw new RangeError('The password is too short for the kinds of character chosen.');
    const pool = chosen.map(c => CHARSETS[c]).join('');
    for (;;) {
        let out = '';
        for (let i = 0; i < length; i++)
            out += pool[randomBelow(pool.length)];
        if (chosen.every(c => [...out].some(ch => CHARSETS[c].includes(ch))))
            return out;
    }
}
export function generatePassphrase(words: number, separator: string): string {
    return Array.from({ length: words }, () => WORDS[randomBelow(WORDS.length)]).join(separator);
}
export const passwordBits = (length: number, classes: CharClass[]) => length * Math.log2([...new Set(classes)].reduce((n, c) => n + CHARSETS[c].length, 0) || 1);
export const passphraseBits = (words: number) => words * Math.log2(WORDS.length);
export const WORDS: readonly string[] = [...new Set(`
able acid acorn actor adapt adobe agent alarm album alert alley alpha amber anchor angle ankle apple apron arena argue arrow atlas attic audio autumn award axis
bacon badge bagel baker balmy bamboo banjo barn basil basin beach beacon beard beetle bench berry bicycle bison blank blaze blend blimp bloom blue board boat bonus book
boost border bottle bounce brain brass brave bread brick bridge brief bright brook broom brush bubble bucket buddy bugle bundle burst butter button cabin cable cactus
cadet camel camera canal candle canoe canvas canyon cargo carpet carrot castle cedar cello chalk charm cheese cherry chess chief chimney cider cinema circle citrus clay
clever cliff clock cloud clover coast cobalt cocoa comet comic coral cotton couch cougar crane crater crayon cricket crisp crown crumb cube cupcake curtain cycle
dagger daisy dance dawn delta denim desert desk dial diary dinner disco dock dolphin domino donkey dragon drama drawer dream drift drum duck dune dust eagle easel
echo eclipse elbow elder ember emerald engine enjoy equal error essay ether event fable falcon fancy farm feast feather fence ferry fiber fiddle field fig finch flame
flask fleet flint flora flute focus foggy forest fossil fox frame fresh frost fruit fudge gadget galaxy garden garlic gate gecko gentle ghost giant ginger glacier glass
globe glove goat golden gorilla grain grape gravel green grid grove guitar habit hammer harbor harvest hazel heart hedge helmet herb hero hiking hobby honey hook horizon
hotel humble husky igloo index indigo inlet island ivory jacket jaguar jam jelly jewel jigsaw jockey journey jungle kayak kernel kettle kiwi koala ladder lagoon lake
lantern laser lava lemon lens level lilac lime linen lion lizard lobster locket lotus lunar lyric magnet mango maple marble market meadow melon mentor meteor mint mirror
mitten mocha monkey mosaic moss motor mountain muffin museum nectar needle nest noble noodle north nugget oasis ocean olive omega onion opal orbit orchid otter oven
owl oxygen paddle palace panda paper parade parrot pasta peach peanut pebble pencil pepper piano picnic pilot pine pixel pizza planet plaza plum pocket polar pony
poppy portal potato prism pulse puzzle quartz quest quiet quill rabbit radar radio raft rain ramp raven recipe reef relay rhythm ribbon ridge river robin robot rocket
rose ruby rumble saddle saffron sail salad salmon sandal satin scarf scout sea shadow shell shield shrimp signal silver sketch sleigh slope smoke snail snow socket solar
sonic spark sphere spice spider spiral sponge spring sprout squid stable stamp star steam stone storm stove straw stream studio sugar summit sunny swan sweater syrup
table tablet tango teapot tempo tent thunder ticket tiger timber toast token topaz torch tower tractor trail train tulip tunnel turtle tuxedo twig umbrella unicorn
uniform valley vanilla velvet violet violin visor vivid voyage waffle wagon walnut walrus wander water wave whale wheat whistle willow window winter wizard wolf wonder
yacht yarn yellow yogurt zebra zenith zero zigzag zinc zipper
`.trim().split(/\s+/))];
