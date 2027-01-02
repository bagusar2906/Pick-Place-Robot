// Questions about the room: sends the server what the robots know and what their cameras see, and has a robot look where that is not enough. Runs in host.js.
import { post } from './worker.js';

const MOST_LOOKS = 3;      // places to look at for one question
const MOST_PICTURES = 20;  // the newest count
const VIEWS = { wrist: 'gripper', base: 'base' };

export const encode = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
};

export class Questions {
  constructor(sim, team) {
    Object.assign(this, { sim, team });
    this.info = null;  // for the page: { text, doing } while it is open, then { text, answer, evidence, by } or { text, trouble }
  }

  /** Answers one question at a time. The robots go on with their work meanwhile. */
  async ask(text) {
    if (this.info?.doing) return;
    this.info = { text, doing: 'Looking at the cameras…' };
    try {
      this.info = { text, ...await this.find(text) };
    } catch (e) {
      this.info = { text, trouble: e.message };
    }
  }

  async find(text) {
    const looks = [], places = new Set(), changes = [];  // what the robots found to be different from their list
    for (;;) {
      const now = await this.photograph();
      this.info = { text, doing: 'Thinking about it…' };
      const pictures = [...looks, ...now].slice(-MOST_PICTURES);
      const reply = await post('/api/question', { text, books: this.books(), facts: this.facts([...places], changes), pictures, may_look: places.size < MOST_LOOKS });
      if (!reply.look) return reply;
      if (places.has(reply.look)) throw new Error(`A robot has looked at the ${reply.look}, but that was not enough for an answer.`);
      places.add(reply.look);
      const before = this.books();
      looks.push(...await this.send(text, reply.look));
      // The robots have corrected their list by now.
      this.books().forEach(({ title, where }, i) => {
        const was = before[i].where, isSame = where.split(',')[0] === was.split(',')[0] && !where.includes('shelf');
        if (where !== was && !isSame) changes.push(where === 'unknown' ? `${title} is not in the ${was}, where the list had it. Nobody knows where it is.` : `${title} was found in the ${where}. Before that look the list had it wrong: ${was}.`);
      });
      if (!changes.length) changes.push('Up to now all books that were looked at for this question are where the list had them before.');
      else changes.splice(0, changes.length, ...changes.filter((line) => !line.startsWith('Up to now')));
    }
  }

  /** What all cameras see at this moment. */
  async photograph() {
    const pictures = [];
    for (const { number, cameras, place, text } of this.team.workers) {
      for (const [name, title] of Object.entries(VIEWS)) {
        const where = place ? `at the ${this.titleOf(place)}` : 'on the way';
        pictures.push({ shows: `right now, ${title} camera of robot ${number}, ${where}${text ? ` (${text})` : ''}`.slice(0, 200), data: await encode(await cameras[name].photograph()) });
      }
    }
    return pictures;
  }

  /** Has a robot look at a place as soon as the robots have done what they are at, before the jobs that wait. Resolves to the pictures. */
  async send(text, place) {
    const { team } = this, album = [], title = this.titleOf(place), job = { name: `look at the ${title}`, kind: 'glance', args: { place, album } };
    this.info = { text, doing: team.busy ? `A robot looks at the ${title} as soon as the work in hand is done…` : `A robot goes to look at the ${title}…` };
    team.addFirst(job);
    // It is over when it neither waits nor is being done, also if somebody has stopped it.
    while (team.queue.includes(job) || team.doing === job) {
      if (team.doing === job) this.info = { text, doing: `A robot goes to look at the ${title}…` };
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
    if (!album.length) throw new Error(`No robot could look at the ${title}. ${team.said}`);
    return Promise.all(album.map(async ({ picture, reads }, i) => ({
      shows: `${title}, look ${i + 1} of ${album.length}, taken for this question`, reads: this.wordsFor(reads), data: await encode(await picture),
    })));
  }

  /** What the server read in a picture, in words. */
  wordsFor(reads) {
    const { slots } = this.team.cell;
    const howIs = ({ slot, flat, on_table: isGood, on_pile: isHigh }) => (
      slot !== undefined ? ` (shelf ${slots[slot].shelf}, place ${slots[slot].place})` : isGood === undefined ? ''
        : isGood ? flat ? isHigh ? ' (lies flat on another book)' : ' (lies flat)' : ' (stands)' : ' (neither stands nor lies flat)');
    return reads.filter(({ id }) => this.team.bookOf(id)).slice(0, 40).map(({ id, look, ...how }) => (
      `${this.team.bookOf(id).title}${howIs(how)}${look ? ' [no tag on its spine could be read, known by title and colour]' : ''}`)).join('; ').slice(0, 2000);
  }

  titleOf(place) { return this.team.cell.isTable(place) ? place : `${place} rack`; }

  /** The list of the robots, in words. */
  books() {
    const { team } = this;
    return this.sim.books.map(({ id, title, colorName }) => {
      const slot = team.slotWith(id), carrier = team.carrierOf(id), holder = team.workers.find(({ machine }) => machine.held?.book.id === id), lentTo = team.library.lent.get(id);
      let where = 'unknown';
      if (lentTo) where = `with ${lentTo}`;
      else if (holder) where = `in the gripper of robot ${holder.number}`;
      else if (carrier) where = `on the tray of robot ${carrier.number}`;
      else if (slot !== undefined) where = `${team.cell.slots[slot].rack} rack, shelf ${team.cell.slots[slot].shelf}, place ${team.cell.slots[slot].place}`;
      else if (team.tabled.has(id)) where = `${team.tabled.get(id).table}${team.tabled.get(id).seen ? '' : ', not in sight at the last look'}`;
      return { id, title, color: colorName, where: where.slice(0, 80) };
    });
  }

  facts(places, changes) {
    const { team } = this;
    return [
      'Shelf 1 is the lowest. Places on a shelf count from the left.',
      ...team.workers.map(({ number, place, text }) => `Robot ${number}: ${place ? `at the ${this.titleOf(place)}` : 'not at any place'}. ${text || 'It has nothing to do.'}`),
      `Jobs that wait: ${team.queue.map(({ name }) => name).slice(0, 8).join(', ') || 'none'}.`,
      `Boxes and people in the way on the floor: ${this.sim.floor.things.filter(({ name }) => !name).length}.`,
      `Visitors: ${team.library.visitors.map((visitor) => team.library.describe(visitor)).join(' ') || 'none'}`,
      ...places.map((place) => `A robot has just looked at the ${this.titleOf(place)} for this question, and corrected the list of books where it was wrong.`),
      ...changes.slice(0, 30),
    ].map((fact) => fact.slice(0, 500));
  }
}
