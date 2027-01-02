// The robots together: the lists they share, and who does what.
import { COLORS } from './simulation.js';
import { Worker, post } from './worker.js';

const FETCH = 5;  // books that one click brings to the table
const count = (books) => `${books} ${books === 1 ? 'book' : 'books'}`;

export class Team {
  /** `say(text, bad)` shows how a job ended, `tell(text)` what there is to say about a request. */
  constructor(sim, cell, cameras, colors, { say, tell }) {
    Object.assign(this, { sim, cell, tell });
    this.said = '';             // how the last job ended
    this.say = (text, bad) => {
      this.said = text;
      say(text, bad);
    };
    // The list of what is in the racks: slot index -> book id. It starts with a complete one and is kept up
    // to date with what the cameras on the grippers see.
    this.shelved = new Map(sim.inventory);
    this.lastTable = new Map(); // book id -> the table where it was last seen
    this.reserved = new Map();  // slot index -> the robot that is taking a book there
    this.places = new Map();    // parking place -> the robot that is there or on its way there
    this.driving = null;        // the robot that may drive
    this.job = { stopped: false };
    this.busy = false;
    this.changes = [];          // what somebody wants to do by hand once the robots have stopped
    this.queue = [];            // jobs to do after this one: { name, work }
    this.rack = '';             // where books go, '' for any rack
    this.table = '';            // where they are brought, '' for any table
    this.isPiling = true;       // whether books are left on the tables in piles
    this.thicknessOf = (id) => this.bookOf(id).thickness;  // the robots know every book's size
    this.workers = sim.machines.map((machine, i) => new Worker(this, machine, cameras[i], colors[i]));
    this.selected = this.workers[0];  // does what one robot is enough for
    this.rackNames = cell.rack.sides.map(({ name }) => name);
  }

  bookOf(id) { return this.sim.books.find((book) => book.id === id); }

  nameOf(id) { return this.bookOf(id)?.name ?? `tag ${id}`; }

  slotWith(id) { return [...this.shelved].find(([, other]) => other === id)?.[0]; }

  /** The robot that has the book on its tray. */
  carrierOf(id) { return this.workers.find((worker) => worker.trayWith(id) !== undefined); }

  isStored(id) { return this.slotWith(id) !== undefined || this.carrierOf(id) !== undefined; }

  /** What the cameras above the tables saw last. */
  seenOnTables() { return this.workers[0].onTables(); }

  /** Where a book is: the name of a rack or a table, or "tray". Without a better idea it is on the main table. */
  rackOf(id) {
    return this.cell.slots[this.slotWith(id)]?.rack
      ?? (this.carrierOf(id) ? 'tray' : this.seenOnTables().find((d) => d.id === id)?.table ?? this.lastTable.get(id) ?? this.cell.tables[0].name);
  }

  /** Takes a book off all lists. */
  forget(id) {
    this.shelved.delete(this.slotWith(id));
    for (const { trayed } of this.workers) for (const [tray, other] of trayed) if (other === id) trayed.delete(tray);
  }

  reset() {
    this.sim.reset();
    this.shelved.clear();
    for (const [slot, id] of this.sim.inventory) this.shelved.set(slot, id);
    for (const worker of this.workers) worker.reset();
  }

  /** Ends the job, and drops those that wait. */
  stop() {
    this.queue = [];
    this.job.stopped = true;
    for (const { machine } of this.workers) machine.stop();
  }

  /** Chooses the robot that does what one is enough for. The page replaces this to show it too. */
  select(worker) { this.selected = worker; }

  // --- jobs -------------------------------------------------------------------------

  /** Lets somebody `change` something by hand that the robots must not be working with. If they are, that stops them first. */
  byHand(change) {
    if (!this.busy) return change();
    this.changes.push(change);
    if (!this.job.stopped) this.stop();
  }

  /** Does `work`, which resolves to what to say at the end. If the robots are busy, it waits for its turn under `name`. */
  async run(work, name = 'a job') {
    if (this.busy) {
      this.queue.push({ name, work });
      return;
    }
    this.said = '';
    return this.start(work);
  }

  async start(work) {
    const went = await this.carryOut(work);
    for (const change of this.changes.splice(0)) change();
    const next = this.queue.shift();
    if (!next) return;
    if (went) return this.start(next.work);
    const dropped = [next, ...this.queue].map((job) => job.name).join(', ');
    this.queue = [];
    this.say(`${this.said} Not started because of that: ${dropped}.`, true);
  }

  /** Does `work` now. Resolves to whether others can follow: it went well, or those were asked for after Stop. */
  async carryOut(work) {
    const holder = this.workers.find(({ machine }) => machine.held);
    if (holder) {
      this.select(holder);  // the button for its gripper works for the chosen one
      const name = this.workers.length > 1 ? `The gripper of robot ${holder.number}` : 'The gripper';
      this.say(`${name} is already holding a book. Make it let go first.`, true);
      return false;
    }
    const job = this.job = { stopped: false };
    const began = this.sim.time;
    this.busy = true;
    this.driving = null;
    this.places.clear();
    this.reserved.clear();
    for (const worker of this.workers) {
      worker.clearStages();
      worker.say('Looking…');
      worker.machine.setGripper(false);
      worker.machine.setSuction(false);
      worker.steady = null;
      worker.settle();
    }
    try {
      const result = await work();
      const seconds = Math.round(this.sim.time - began);
      const took = this.moved ? ` It took ${seconds < 60 ? '' : `${Math.floor(seconds / 60)} min `}${seconds % 60} s.` : '';
      this.say(job.stopped ? 'Stopped.' : result + took);
      return true;
    } catch (e) {
      this.say(e.message, true);
      return job.stopped;
    } finally {
      this.busy = false;
      this.moved = 0;
      for (const worker of this.workers) {
        worker.plans.clear();
        worker.say('');
      }
    }
  }

  /**
   * Has each of the `workers` do `work(worker)` at the same time, while the others, and those that are done, stay out of the way.
   * If one fails the others finish theirs. Then this throws what went wrong first.
   */
  async together(work, workers = this.workers) {
    const open = new Set(workers), errors = [];
    await Promise.all(this.workers.map(async (worker) => {
      if (open.has(worker)) {
        try {
          // After a stop both may stand where the other one has to go.
          if (worker.index && worker.isAstray) await worker.stepAside();
          if (!this.job.stopped) await work(worker);
        } catch (e) {
          errors.push(e);
        }
      }
      try {
        if (!this.job.stopped) await worker.fold();
      } catch (e) {
        errors.push(e);  // what went wrong before matters more
      }
      open.delete(worker);
      while (open.size && !this.job.stopped) {
        try {
          if (!await worker.standBy()) break;
        } catch (e) {
          console.warn(`Robot ${worker.number} cannot make room:`, e.message);
          if (!await worker.pause(2)) break;
        }
      }
    }));
    if (errors.length) throw errors[0];
  }

  /** The robot to do something with one book: the one that has it or is where it is, else the selected one. */
  nearest(id) { return this.carrierOf(id) ?? this.workers.find(({ place }) => place === this.rackOf(id)) ?? this.selected; }

  /** Takes one book `to` the "racks", the name of a table, or "table" for any of them. */
  async moveOne(id, to, rack = this.rack) {
    // It may have got there since somebody asked for this.
    if (to === 'racks' && this.slotWith(id) !== undefined) return `${this.nameOf(id)} is in the racks already.`;
    let where;
    await this.together(async (worker) => {
      where = await worker.move(id, to, { rack });
    }, [this.nearest(id)]);
    this.moved = 1;
    return `Done. ${this.nameOf(id)} is now ${this.cell.isTable(where) ? 'on' : 'in'} the ${where}.`;
  }

  /** Sends a robot to a parking place. */
  drive(name, robot = this.selected) {
    return this.together(async (worker) => {
      const seen = await worker.lookAtTables();
      if (await worker.fold()) await worker.park(name, seen);
    }, [robot]);
  }

  /**
   * Takes the books `ids` `to` the "racks", the name of a table, or "table" for any of them. Each robot takes its share: as many as fit ride on its tray, and one
   * more stays in the gripper. Resolves to how many they moved, or null if stopped.
   * Books the arm cannot move, or that the camera does not see, are skipped and reported at the end.
   */
  async moveAll(ids, to, rack = this.rack) {
    const left = new Set(ids), skipped = new Map(), claims = new Map(), active = new Set(), idle = new Set();
    for (const id of ids) if (this.carrierOf(id)) claims.set(id, this.carrierOf(id));
    let moved = 0;
    const work = async (worker) => {
      let loading = true, share = 0;
      for (;;) {
        // Those in a pile can be seen once what is on them is gone.
        const seen = await worker.survey();
        if (this.job.stopped) return;
        const open = [...left].filter((id) => !skipped.has(id) && (claims.get(id) ?? worker) === worker);
        if (!open.length) return;
        const aboard = open.filter((id) => worker.trayWith(id) !== undefined);
        const waiting = open.filter((id) => this.slotWith(id) !== undefined || seen.some((d) => d.id === id && d.on_table));
        // First those where the robot is, then where most are, but rather not where the other robot works.
        const near = (id) => waiting.filter((other) => this.rackOf(other) === this.rackOf(id)).length
          + (this.rackOf(id) === worker.landmark ? 1000 : 0) - (worker.isTaken(this.rackOf(id)) ? 5000 : 0);
        waiting.sort((a, b) => near(b) - near(a));
        if (!aboard.length) {
          loading = true;
          share = Math.ceil(open.length / active.size);
        }
        const promised = [...claims].filter(([id, other]) => other !== worker && left.has(id)).length;  // places the other robot needs
        const fits = worker.freeTray().length && (to !== 'racks' || worker.freeSlots(rack).length > aboard.length + promised);
        const load = loading && waiting.length && fits && open.length - aboard.length > 1 && aboard.length < share - 1;
        const id = loading && waiting.length ? waiting[0] : aboard[0];
        if (id === undefined) {
          // The other robot may uncover one or make room, but not if it waits as well.
          idle.add(worker);
          if ([...active].every((other) => idle.has(other))) return;
          if (!await worker.standBy('Waiting for a book that it can take.')) return;
          continue;
        }
        idle.delete(worker);
        if (!load) loading = false;  // this one goes straight there, and then those on the tray
        claims.set(id, worker);
        worker.heading = this.carrierOf(id) ? null : this.rackOf(id);
        try {
          if (await worker.move(id, load ? 'tray' : to, { rack }) === null) return;
          if (!load) {
            left.delete(id);
            moved += 1;
          }
          skipped.clear();  // the book that moved may have been in the way
        } catch (e) {
          if (!e.noMotion || worker.machine.held) throw e;
          skipped.set(id, `${this.nameOf(id)}: ${e.message}`);
          if (worker.trayWith(id) === undefined) claims.delete(id);
        } finally {
          worker.heading = null;
        }
      }
    };
    const workers = ids.length === 1 ? [this.nearest(ids[0])] : this.workers;
    for (const worker of workers) active.add(worker);
    try {
      await this.together((worker) => work(worker).finally(() => active.delete(worker)), workers);
    } catch (e) {
      throw new Error(moved ? `Moved ${moved}. ${e.message}` : e.message);
    }
    if (this.job.stopped) return null;
    const unseen = [...left].filter((id) => !skipped.has(id)).map((id) => this.nameOf(id));
    if (unseen.length) skipped.set(null, `The camera does not see ${unseen.join(' or ')}. It may be under another book, or in a rack where Take stock finds it.`);
    if (skipped.size) throw new Error(`Moved ${moved}. ${[...skipped.values()].join(' ')}`);
    this.moved = moved;
    return moved;
  }

  /** Takes every book on the tables and on the trays to the racks. */
  async fillRacks(rack = this.rack) {
    await (this.workers.find(({ place }) => this.cell.isTable(place)) ?? this.workers[0]).survey();
    const moved = await this.moveAll(this.sim.books.map(({ id }) => id).filter((id) => this.slotWith(id) === undefined), 'racks', rack);
    const full = this.shelved.size === this.cell.slots.length ? ' The racks are full.' : '';
    return moved ? `Done. Moved ${count(moved)} to the racks.${full}` : `No book is on a table.${full}`;
  }

  /** Fetches a few books from anywhere in the racks. */
  async fetchBooks(table = this.table) {
    const left = [...this.shelved.values()], ids = [];
    while (ids.length < FETCH && left.length) ids.push(...left.splice(Math.floor(Math.random() * left.length), 1));
    const moved = await this.moveAll(ids, table || 'table');
    return `Done. Moved ${count(moved)} to the ${table || 'tables'}.`;
  }

  /** Has the robots look at the shelves of the racks `names`. Resolves to what they found, in words, or to null if stopped. */
  async takeStock(names = this.rackNames) {
    const before = new Map([...this.shelved].map(([slot, id]) => [id, slot])), left = [...names];
    await this.together(async (worker) => {
      while (left.length) {
        // First the rack where it is, and rather not one where the other robot is.
        const near = (name) => (worker.isTaken(name) ? 0 : worker.place === name ? 2 : 1);
        left.sort((a, b) => near(b) - near(a));
        if (!await worker.checkRack(left.shift())) return;
      }
    }, this.workers.slice(0, names.length));
    if (this.job.stopped) return null;
    const onTable = new Set(this.seenOnTables().map((d) => d.id));
    const list = (ids) => (ids.length > 6 ? `${ids.length} books` : ids.map((id) => this.nameOf(id)).join(', '));
    const moved = [...this.shelved].filter(([slot, id]) => before.get(id) !== slot).map(([, id]) => id);
    const gone = [...before.keys()].filter((id) => !this.isStored(id) && !onTable.has(id));
    return `Done. ${count(this.shelved.size)} in the racks. `
      + (moved.length ? `Not where the list had them: ${list(moved)}.` : 'All are where the list has them.')
      + (gone.length ? ` Not found: ${list(gone)}.` : '');
  }

  /** Sorts the books in `rack`, or in all racks if it is ''. Resolves to what was done, in words, or to null if stopped. */
  async sortBooks(rack, by) {
    // A book where the list has an empty place would be run into.
    if (await this.takeStock(rack ? [rack] : this.rackNames) === null) return null;
    const books = this.sim.books.filter(({ id }) => this.isStored(id)).sort(ORDERS[by]);
    const { moves } = await post('/api/sort', {
      rack: rack || null, at: this.workers.map(({ place }) => (this.rackNames.includes(place) ? place : null)),
      books: books.map(({ id }) => ({ id, slot: this.slotWith(id) ?? null, robot: this.carrierOf(id)?.index ?? 0 })),
    });
    // A move has to wait for those before it with the same book or place.
    const where = new Map(books.map(({ id }) => [id, this.slotWith(id)])), last = new Map();
    for (const move of moves) {
      const keys = [`book ${move.id}`, where.get(move.id), move.slot].filter((key) => key !== undefined && key !== null);
      move.after = keys.map((key) => last.get(key)).filter(Boolean);
      for (const key of keys) last.set(key, move);
      where.set(move.id, move.slot);
    }
    const title = `${rack ? `the ${rack} rack` : 'the racks'} by ${by === 'color' ? 'colour' : by}`;
    let done = 0, failed = false;
    try {
      await this.together(async (worker) => {
        for (const move of moves.filter(({ robot }) => robot === worker.index)) {
          while (!failed && !move.after.every((other) => other.done)) {
            if (!await worker.standBy('Waiting for a place to be free.')) return;
          }
          if (failed) return;
          this.tell(`Sorting ${title}: ${done} of ${moves.length} moves done.`);
          try {
            if (await worker.move(move.id, move.slot === null ? 'tray' : 'racks', { slot: move.slot ?? undefined }) === null) return;
          } catch (e) {
            failed = true;
            throw e;
          }
          move.done = true;
          done += 1;
        }
      });
    } catch (e) {
      throw new Error(`Sorting ended after ${done} of ${moves.length} moves. ${e.message}`);
    }
    if (this.job.stopped) return null;
    this.tell('');
    this.moved = moves.length;
    return moves.length ? `Done. Sorted ${title}, in ${moves.length} ${moves.length === 1 ? 'move' : 'moves'}.` : `Nothing to do. It is sorted already: ${title}.`;
  }

  /** Has the server turn a request in plain words into actions, and carries them out. */
  async fulfil(text) {
    this.tell('');
    for (const worker of this.workers) worker.say('Thinking…');
    await this.workers[0].survey();
    const { actions, reply } = await post('/api/ask', {
      text, books: this.sim.books.map(({ id, title, colorName }) => ({ id, title, color: colorName, place: this.rackOf(id) })) });
    this.tell(reply);
    let moved = 0, said = '';
    for (const { do: what, books, to, by } of actions) {
      if (this.job.stopped) return null;
      if (what === 'drive') await this.drive(to === 'table' ? this.cell.tables[0].name : to);
      else if (what === 'check') said = await this.takeStock(to === 'racks' ? this.rackNames : [to]);
      else if (what === 'sort') said = await this.sortBooks(to === 'racks' ? '' : to, by);
      else {
        const toTable = to === 'table' || this.cell.isTable(to);
        const isThere = (at) => (to === 'table' ? this.cell.isTable(at) : to === 'racks' ? this.rackNames.includes(at) : at === to);
        moved += await this.moveAll(books.filter((id) => !isThere(this.rackOf(id))), toTable ? to : 'racks', toTable || to === 'racks' ? '' : to);
      }
    }
    if (said) return said;
    if (moved) return `Done. Moved ${count(moved)}.`;
    return actions.some((action) => action.do === 'drive') ? 'Done.' : actions.length ? 'Already there.' : 'Ready.';
  }
}

const colorRank = new Map(COLORS.map(([name], i) => [name, i]));
const ORDERS = {
  title: (a, b) => a.title.localeCompare(b.title, 'en'),
  color: (a, b) => colorRank.get(a.colorName) - colorRank.get(b.colorName) || ORDERS.title(a, b),
};
