// The robots together: the lists they share, and who does what.
import { COLORS } from './simulation.js';
import { Worker, post } from './worker.js';

const MOST_SOLVED = 3;  // books of one job for which it is worth finding out what is wrong
const FETCH = 5;  // books that one click brings to the table
const UNDER = 0.15;  // m from a book, within which another one on it may hide it
const MOST_TOLD = 3;  // errands that failed of which the message at the end tells
/** What the robots can be asked to do, by name. What a job has to remember to go on after a reload of the page it writes into its `args`. */
const JOBS = {
  fill: (team, { rack }) => team.fillRacks(rack),
  fetch: (team, args) => team.fetchBooks(args),
  stock: (team) => team.takeStock(),
  sort: (team, { rack, by }) => team.sortBooks(rack, by),
  mix: (team) => team.mixUp(),
  ask: (team, args) => team.fulfil(args),
  drive: async (team, { place, robot }) => {
    await team.drive(place, team.workers[robot]);
    return `${team.titleOf(team.workers[robot])} is at the ${place}${team.cell.isTable(place) ? '' : ' rack'}.`;
  },
  clear: (team) => team.putAway(),
  trouble: (team, { what }) => team.makeTrouble(what),
  glance: (team, { place, album }) => team.glance(place, album),
};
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
    // What is on the tables: book id -> { table, seen, last }, where `seen` is how a robot last saw it, or null if not, as it may be under another.
    // Then `last` is how it was before, if a robot ever saw it there.
    this.tabled = new Map();
    this.unclear = new Set();   // places in the racks where the list has no book, but a robot could not see whether that is so
    this.reserved = new Map();  // slot index -> the robot that is taking a book there
    this.places = new Map();    // parking place -> the robot that is there or on its way there, or somebody who takes a book there, see library.js
    this.driving = null;        // the robot that may drive
    this.job = { stopped: false };
    this.doing = null;          // the job in hand, unless that is errands
    this.busy = false;
    this.changes = [];          // what somebody wants to do by hand once the robots have stopped
    this.queue = [];            // jobs to do after this one: { name, kind, args }, see JOBS, or errands with one book: { name, book, to, rack }
    this.rack = '';             // where books go, '' for any rack
    this.table = '';            // where they are brought, '' for any table
    this.isPiling = true;       // whether books are left on the tables in piles
    this.thicknessOf = (id) => this.bookOf(id).thickness;  // the robots know every book's size
    this.workers = sim.machines.map((machine, i) => new Worker(this, machine, cameras[i], colors[i]));
    this.listTables();
    this.selected = this.workers[0];  // does what one robot is enough for
    this.rackNames = cell.rack.sides.map(({ name }) => name);
  }

  bookOf(id) { return this.sim.books.find((book) => book.id === id); }

  nameOf(id) { return this.bookOf(id)?.name ?? `tag ${id}`; }

  slotWith(id) { return [...this.shelved].find(([, other]) => other === id)?.[0]; }

  /** The robot that has the book on its tray. */
  carrierOf(id) { return this.workers.find((worker) => worker.trayWith(id) !== undefined); }

  isStored(id) { return this.slotWith(id) !== undefined || this.carrierOf(id) !== undefined; }

  /** What the robots last saw on the tables, and the piles from which they have taken the top book since. Nobody has seen those, so they have no id. */
  seenOnTables() {
    const { top } = this.cell.table, thin = Math.min(...this.cell.book.thicknesses);
    const rests = this.workers.map(({ taken }) => taken).filter((taken) => taken && taken.position[2] - taken.thickness / 2 > top + 0.01)
      .map(({ position: [x, y, z], yaw, flat, thickness, table }) => (
        { id: null, position: [x, y, z - (thickness + thin) / 2], yaw, flat, thickness: thin, table, on_table: true, on_pile: false }));
    return [...[...this.tabled.values()].map(({ seen }) => seen).filter(Boolean), ...rests];
  }

  /** Whether a book that a robot has seen on a table is out of sight now, but not because another one lies there. Then something without a tag may be on it. */
  isShrouded(id) {
    const { table, seen, last } = this.tabled.get(id) ?? {};
    if (!last || seen || this.workers.some(({ machine }) => machine.held?.book.id === id)) return false;
    return ![...this.tabled.values()].some((other) => other.table === table && other.seen && Math.hypot(other.seen.position[0] - last.position[0], other.seen.position[1] - last.position[1]) < UNDER);
  }

  /** Where such books are. Nothing should be put there. */
  hiddenSpots() { return [...this.tabled].filter(([id]) => this.isShrouded(id)).map(([, { last }]) => last); }

  /** At the start the robots know which books are on which table, but not where there. */
  listTables() {
    this.tabled.clear();
    for (const { id, start, object } of this.sim.books) if (start) this.tabled.set(id, { table: this.cell.tableAt(object.position), seen: null });
  }

  /** Puts on the list what a robot has `found` on a whole `table`. Books that should be there and are not in sight may be under others. */
  noteTable(table, found) {
    for (const worker of this.workers) if (worker.taken?.table === table) worker.taken = null;
    for (const entry of this.tabled.values()) {
      if (entry.table !== table) continue;
      entry.last = entry.seen ?? entry.last;
      entry.seen = null;
    }
    for (const seen of found) {
      if (!seen.on_table && this.isStored(seen.id)) continue;
      if (this.bookOf(seen.id)?.isOut) continue;  // somebody at the table has it in their hands
      this.forget(seen.id);  // somebody may have taken it out of where the lists have it
      this.tabled.set(seen.id, { table, seen });
    }
  }

  /** Where a book is: the name of a rack or a table, or "tray". Without a better idea it is on the main table. */
  rackOf(id) {
    return this.cell.slots[this.slotWith(id)]?.rack
      ?? (this.carrierOf(id) ? 'tray' : this.tabled.get(id)?.table ?? this.cell.tables[0].name);
  }

  /** Whether the lists have a book at `place`: a rack, a table, or any of the "racks" or of the tables, "table". */
  isAt(id, place) {
    const at = this.rackOf(id);
    return place === 'table' ? this.cell.isTable(at) : place === 'racks' ? this.rackNames.includes(at) : at === place;
  }

  /** Takes a book off all lists. */
  forget(id) {
    this.shelved.delete(this.slotWith(id));
    this.tabled.delete(id);
    for (const { trayed } of this.workers) for (const [tray, other] of trayed) if (other === id) trayed.delete(tray);
  }

  reset() {
    this.library?.reset();
    this.solver?.reset();
    this.sim.reset();
    this.shelved.clear();
    this.unclear.clear();
    for (const [slot, id] of this.sim.inventory) this.shelved.set(slot, id);
    this.listTables();
    for (const worker of this.workers) worker.reset();
  }

  /** Ends the job, and drops those that wait. Who waits for a book leaves. */
  stop() {
    this.library?.close();
    this.queue = [];
    this.job.stopped = true;
    for (const { machine } of this.workers) machine.stop();
  }

  /** What becomes of the errand with book `id`: "waiting", "running", "ending", or null if there is none. */
  errandOf(id) {
    const errand = this.workers.find((worker) => worker.errand?.book === id)?.errand;
    if (errand) return errand.cancelled || this.job.stopped ? 'ending' : 'running';
    return this.queue.some(({ book }) => book === id) ? 'waiting' : null;
  }

  /** Ends the errand with book `id`, or takes it off the list. All else goes on. */
  cancel(id) {
    this.queue = this.queue.filter(({ book }) => book !== id);
    const worker = this.workers.find(({ errand }) => errand?.book === id);
    if (!worker) return;
    worker.errand.cancelled = true;
    worker.machine.stop();
  }

  /** Chooses the robot that does what one is enough for. */
  select(worker) { this.selected = worker; }

  // --- jobs -------------------------------------------------------------------------

  /**
   * Lets somebody `change` something by hand that the robots must not be working with. If they are, that stops them first.
   * Not if it is about a `worker` that only waits for somebody to take the book out of its gripper.
   */
  byHand(change, worker) {
    if (!this.busy || worker?.isHolding) return change();
    this.changes.push(change);
    if (!this.job.stopped) this.stop();
  }

  /** What to call a robot at the start of a sentence. */
  titleOf({ number }) { return this.workers.length > 1 ? `Robot ${number}` : 'The robot'; }

  /** Does a job of this `kind`, see JOBS. If the robots are busy, it waits for its turn under `name`. */
  run(kind, args, name) { return this.add({ name, kind, args }); }

  /** Has a robot take one book `to` the "racks", the name of a table, or "table" for any of them. Each robot does one such errand at a time. */
  send(id, to, rack = this.rack) { return this.add({ name: `${this.nameOf(id)} to the ${to}`, book: id, to, rack }); }

  /** Like `send`, but for the library, and before the first errand in the queue with a book for which `isLater`. */
  sendFirst(id, to, isLater) {
    const at = this.queue.findIndex(({ book }) => book !== undefined && isLater(book)), errand = { name: `${this.nameOf(id)} to the ${to}`, book: id, to, rack: '', forLibrary: true };
    if (at < 0) return this.add(errand);
    this.queue.splice(at, 0, errand);
  }

  /** Like `add`, but before all that waits. */
  addFirst(job) {
    if (!this.busy) return this.add(job);
    this.queue.unshift(job);
    return undefined;
  }

  /** The jobs to go on with after a reload: what the robots are doing and what waits. */
  get pending() {
    const open = !this.busy || this.job.stopped ? [] : this.doing ? [this.doing] : this.workers.map(({ errand }) => errand).filter((errand) => errand && !errand.cancelled);
    return [...open, ...this.queue].filter(({ kind }) => kind !== 'clear' && kind !== 'glance' && kind !== 'trouble').map(({ name, kind, args, book, to, rack, forLibrary }) => ({ name, kind, args, book, to, rack, forLibrary }));
  }

  /** Goes on with the `jobs` that were `pending`. First the robots put away what they hold. */
  resume(jobs) {
    if (!jobs.length) return;
    if (this.workers.some(({ machine }) => machine.held)) this.queue.push({ name: 'put away what is in the grippers', kind: 'clear', args: {} });
    this.queue.push(...jobs.slice(0, -1));
    this.add(jobs.at(-1));
  }

  async add(job) {
    this.queue.push(job);
    if (this.busy) return;
    this.said = '';
    while (this.queue.length) {
      // Errands stay in the queue until a robot takes them.
      const went = await this.carryOut(this.queue[0].kind ? this.queue.shift() : null);
      for (const change of this.changes.splice(0)) change();
      if (went || !this.queue.length) continue;
      const dropped = this.queue.map(({ name }) => name).join(', ');
      this.queue = [];
      this.say(`${this.said} Not started because of that: ${dropped}.`, true);
    }
  }

  /** Does the job `doing` now, or the errands if it is null. Resolves to whether others can follow: it went well, or those were asked for after Stop. */
  async carryOut(doing) {
    const holders = this.workers.filter(({ machine }) => machine.held);
    // One robot can do errands while the other one has its hand full.
    if (holders.length && doing?.kind !== 'clear' && (doing || holders.length === this.workers.length)) {
      const [holder] = holders;
      this.select(holder);  // the button for its gripper works for the chosen one
      const name = this.workers.length > 1 ? `The gripper of robot ${holder.number}` : 'The gripper';
      this.say(`${name} is already holding a book. Make it let go first.`, true);
      return false;
    }
    const job = this.job = { stopped: false };
    this.doing = doing;
    const began = this.sim.time;
    this.busy = true;
    this.makeReady();
    try {
      const result = await (doing ? JOBS[doing.kind](this, doing.args) : this.doErrands());
      const seconds = Math.round(this.sim.time - began);
      const took = this.moved ? ` It took ${seconds < 60 ? '' : `${Math.floor(seconds / 60)} min `}${seconds % 60} s.` : '';
      this.say(job.stopped ? 'Stopped.' : result + took);
      return true;
    } catch (e) {
      this.say(e.message, true);
      return job.stopped;
    } finally {
      this.busy = false;
      this.doing = null;
      this.moved = 0;
      for (const worker of this.workers) {
        worker.drawWay();
        worker.say('');
      }
    }
  }

  /** Makes the robots ready for something new, wherever they are. */
  makeReady() {
    this.driving = null;
    for (const [name, holder] of this.places) if (!holder.isPerson) this.places.delete(name);
    this.reserved.clear();
    for (const worker of this.workers) {
      worker.clearStages();
      worker.say('Looking…');
      worker.startAfresh();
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
          if (worker.index && worker.isAstray && !worker.machine.held) await worker.stepAside();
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

  /** The errands that can be done now: those before the next job that takes all robots. */
  openErrands() {
    const end = this.queue.findIndex(({ kind }) => kind);
    return end < 0 ? this.queue : this.queue.slice(0, end);
  }

  /**
   * Takes an errand for `worker` off the queue, if there is one for it: the first, but rather not one whose book may be under others that leave before.
   * One where the other robot is busy has to wait, so that this robot stays free for what is asked for next. `ready` robots have none.
   */
  takeErrand(worker, ready) {
    const fits = this.openErrands().filter(({ book }) => {
      const carrier = this.carrierOf(book), best = this.nearest(book);
      if (carrier) return carrier === worker;
      if (worker.isTaken(this.rackOf(book)) && worker.others.some(({ errand }) => errand)) return false;
      return best === worker || !ready.has(best);
    });
    const isFree = ({ book }) => this.carrierOf(book) === worker || !worker.isTaken(this.rackOf(book));
    const isSeen = ({ book }) => this.isStored(book) || Boolean(this.tabled.get(book)?.seen?.on_table);
    // At a table where no robot has seen any of them, such as that in the reading room, there is nothing to wait for.
    const isInSight = (one) => isSeen(one) || !fits.some((other) => isSeen(other) && this.rackOf(other.book) === this.rackOf(one.book));
    const errand = fits.find((one) => isFree(one) && isInSight(one)) ?? fits.find(isFree) ?? fits[0];
    if (errand) this.queue = this.queue.filter((other) => other !== errand);
    return errand;
  }

  /** Has the robots do the errands in the queue, each one at a time, also those that are added meanwhile. Resolves to what was done, in words. */
  async doErrands() {
    const ready = new Set(), present = new Set(), failed = [];
    let last = '', moved = 0, ended = 0, over = false;
    const isOver = () => {
      over ||= !this.workers.some(({ errand }) => errand)
        && !this.openErrands().some(({ book }) => !this.carrierOf(book) || present.has(this.carrierOf(book)));
      return over;
    };
    await this.together(async (worker) => {
      present.add(worker);
      try {
        while (!over && !this.job.stopped) {
          if (worker.machine.held) {
            // It was cancelled, or failed, with a book in the gripper.
            if (isOver()) return;
            worker.isHolding = true;
            worker.say(`Holding ${worker.machine.held.book.name}. Make it let go.`);
            await new Promise((resolve) => { setTimeout(resolve, 200); });
            continue;
          }
          if (worker.isHolding) {
            worker.isHolding = false;
            worker.startAfresh();
            await worker.pause(1);  // until the book has come to rest
          }
          ready.add(worker);
          await null;  // so that the other one is ready too, and the nearest gets it
          const errand = over ? null : this.takeErrand(worker, ready);
          if (!errand) {
            if (isOver()) return;
            try {
              if (await worker.fold()) await worker.standBy();
            } catch (e) {
              console.warn(`Robot ${worker.number} cannot make room:`, e.message);
              await worker.pause(2);
            }
            continue;
          }
          ready.delete(worker);
          let where = null, error = null;
          last = '';
          worker.errand = errand;
          worker.heading = this.carrierOf(errand.book) ? null : this.rackOf(errand.book);
          try {
            // It may have got there since somebody asked for this.
            if (errand.to === 'racks' && this.slotWith(errand.book) !== undefined) last = `${this.nameOf(errand.book)} is in the racks already.`;
            else where = await worker.move(errand.book, errand.to, { rack: errand.rack });
          } catch (e) {
            error = e;
          } finally {
            worker.errand = null;
            worker.heading = null;
          }
          if (this.job.stopped) return;
          if (where !== null) {
            moved += 1;
            last = `Done. ${this.nameOf(errand.book)} is now ${this.cell.isTable(where) ? 'on' : 'in'} the ${where}.`;
          } else if (errand.cancelled) {
            ended += 1;
            last = `Cancelled: ${errand.name}.`;
            if (!worker.machine.held) worker.startAfresh();
            if (!worker.machine.held && this.workers.length > 1 && worker.isAstray) {
              await worker.stepAside().catch((e) => console.warn(`Robot ${worker.number} cannot make room:`, e.message));
            }
          } else if (error) {
            failed.push(last = error.message);
            if (failed.length > MOST_TOLD) failed.shift();  // the errands of a library go on for days
            if (worker.machine.held && this.library?.isOpen) await this.freeHand(worker);
          }
          this.say(last, Boolean(error) && !errand.cancelled);
        }
      } finally {
        present.delete(worker);
        ready.delete(worker);
        worker.isHolding = false;
      }
    });
    if (this.job.stopped) return null;
    this.moved = moved;
    const held = this.workers.filter(({ machine }) => machine.held).map(({ machine }) => ` ${machine.held.book.name} is still in a gripper. Make it let go.`).join('');
    if (failed.length) throw new Error((moved ? `Moved ${moved}. ` : '') + failed.join(' ') + held);
    if (moved + ended < 2) return last + held;
    return `Done. Moved ${count(moved)}.${ended ? ` Cancelled ${ended}.` : ''}${held}`;
  }

  /** Has a robot put away the book that it still holds after something went wrong, so that it need not wait for somebody. */
  async freeHand(worker) {
    try {
      await worker.putAway();
    } catch (e) {
      console.warn(`Robot ${worker.number} cannot put its book away:`, e.message);
    }
    if (!worker.machine.held) worker.startAfresh();
  }

  /** Has the robots put away the books they hold. Resolves to what was done, in words. */
  async putAway() {
    await this.together((worker) => worker.putAway(), this.workers.filter(({ machine }) => machine.held));
    return 'Done.';
  }

  /** Has somebody mix up the books in the racks. Resolves to what happened, in words. */
  async mixUp() {
    if (!this.workers.every((worker) => worker.isHome())) throw new Error('Fold the arm first, with Go home.');
    const moved = this.sim.mixUp();
    return `Somebody moved ${count(moved)} in the racks. The ${this.workers.length > 1 ? 'robots do' : 'robot does'} not know that yet.`;
  }

  /** Has somebody cause some trouble, of this kind, and asks for the book that it is about. Resolves to what happened, in words. */
  async makeTrouble(what) {
    const { sim } = this;
    let book, said;
    if (what === 'swapped') {
      const pair = sim.swapPair([...this.shelved.values()]);
      if (!pair) throw new Error('There are not enough books in the racks for that.');
      [book] = pair;
      said = `Somebody swapped ${pair[0].title} with another book in the same rack.`;
      this.send(book.id, this.table || 'table');
    } else {
      // The robots have to have seen the table before, to be able to tell a difference.
      const table = sim.tableFor(what);
      if (!table) throw new Error(what === 'parcel' ? 'No book lies on a table. Bring some first.' : 'For that a pile of two books has to lie on a table. Bring some first.');
      await this.together(async (worker) => {
        worker.isFresh = false;
        await worker.visit(table);
      }, [this.workers.find(({ place }) => place === table) ?? this.selected]);
      if (this.job.stopped) return null;
      book = what === 'parcel' ? sim.leaveParcel(table) : sim.layCrooked(table);
      if (!book) throw new Error(`There is no room for that on the ${table}.`);
      said = what === 'parcel' ? `Somebody left a parcel on ${book.title}, on the ${table}.` : `Somebody dropped ${book.title} on the ${table}, so that it lies crooked.`;
      this.send(book.id, 'racks');
    }
    this.solver?.failed.delete(book.id);  // this is something new
    return `${said} The robots do not know that. One is to fetch it now.`;
  }

  /** Sends a robot to a parking place. */
  drive(name, robot = this.selected) {
    return this.together(async (worker) => {
      if (this.cell.isTable(name)) await worker.visit(name);
      else if (await worker.fold()) await worker.park(name, this.seenOnTables());
    }, [robot]);
  }

  /**
   * Takes the books `ids` `to` the "racks", the name of a table, or "table" for any of them. Each robot takes its share: as many as fit ride on its tray, and one
   * more stays in the gripper. Resolves to how many they moved, or null if stopped.
   * Books the arm cannot move, or that are nowhere in sight, are skipped and reported at the end.
   * With `all` that is also every book that turns up on a table.
   */
  async moveAll(ids, to, rack = this.rack, { all = false } = {}) {
    const left = new Set(ids), skipped = new Map(), claims = new Map(), active = new Set(), idle = new Set();
    const done = new Set(), looked = new Set();  // books that were moved, and tables that were looked at or are about to be
    const dug = new Set();    // books that were looked for under others
    const toTable = to !== 'racks';
    for (const id of ids) if (this.carrierOf(id)) claims.set(id, this.carrierOf(id));
    let moved = 0;
    const work = async (worker) => {
      let loading = true, share = 0;
      for (;;) {
        // Those in a pile can be seen once what is on them is gone.
        const seen = await worker.survey();
        if (this.job.stopped) return;
        if (worker.isFresh) looked.add(worker.place);
        if (all) for (const d of seen) if (d.id !== null && d.on_table && !done.has(d.id)) left.add(d.id);
        const open = [...left].filter((id) => !skipped.has(id) && (claims.get(id) ?? worker) === worker);
        // Tables to look at, first the one where it is. Books not in sight are looked for where the list has them, then elsewhere.
        const hidden = new Set(open.filter((id) => !this.isStored(id) && !seen.some((d) => d.id === id)).map((id) => this.rackOf(id)));
        let unknown = all || hidden.size ? this.cell.tables.map(({ name }) => name).filter((name) => !looked.has(name)) : [];
        if (!all && ([...hidden].some((name) => worker.isTaken(name)) || unknown.some((name) => hidden.has(name)))) unknown = unknown.filter((name) => hidden.has(name));
        unknown = unknown.filter((name) => !worker.isTaken(name)).sort((a, b) => (b === worker.place) - (a === worker.place));
        if (!open.length && !unknown.length) return;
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
        // To a table all ride on the tray, as the gripper has to be free to look there first.
        const load = loading && waiting.length && fits && (toTable ? aboard.length < share : open.length - aboard.length > 1 && aboard.length < share - 1);
        let id = loading && waiting.length && (load || !toTable || !aboard.length) ? waiting[0] : aboard[0];
        if (id === undefined && unknown.length) {
          const [name] = unknown;
          idle.delete(worker);
          looked.add(name);
          worker.heading = name;
          try {
            if (!await worker.visit(name)) return;
          } finally {
            worker.heading = null;
          }
          continue;
        }
        if (id === undefined) {
          // The other robot may uncover one or make room, but not if it waits as well.
          idle.add(worker);
          if (![...active].every((other) => idle.has(other))) {
            if (!await worker.standBy('Waiting for a book that it can take.')) return;
            continue;
          }
          // Nobody will. So it looks under the books there itself.
          id = open.find((other) => this.tabled.has(other) && !dug.has(other) && !worker.isTaken(this.rackOf(other)));
          if (id === undefined) return;
          dug.add(id);
        }
        idle.delete(worker);
        if (!load) loading = false;  // this one goes straight there, and then those on the tray
        claims.set(id, worker);
        worker.heading = this.carrierOf(id) ? null : this.rackOf(id);
        try {
          if (await worker.move(id, load ? 'tray' : to, { rack, dig: dug.has(id), patient: true }) === null) return;
          if (!load) {
            left.delete(id);
            done.add(id);
            moved += 1;
          }
          skipped.clear();  // the book that moved may have been in the way
        } catch (e) {
          if (worker.machine.held || !(e.noMotion || e.unseen)) throw e;
          if (e.unseen && !dug.has(id)) continue;  // it is among the missing now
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
    // Nothing else will free those that are left.
    const open = [...left].filter((id) => this.solver?.canHelp(id)).slice(0, MOST_SOLVED);
    if (open.length) {
      await this.together(async (worker) => {
        for (const id of open) {
          try {
            if (await worker.move(id, to, { rack }) === null) return;
            left.delete(id);
            skipped.delete(id);
            moved += 1;
          } catch (e) {
            if (worker.machine.held) throw e;
            skipped.set(id, `${this.nameOf(id)}: ${e.message}`);
          }
        }
      }, [this.nearest(open[0])]);
      if (this.job.stopped) return null;
    }
    const unseen = [...left].filter((id) => !skipped.has(id)).map((id) => this.nameOf(id));
    if (unseen.length) skipped.set(null, `Not in sight on the tables: ${unseen.join(', ')}. It may be under another book, or in a rack where Take stock finds it.`);
    if (skipped.size) throw new Error(`Moved ${moved}. ${[...skipped.values()].join(' ')}`);
    this.moved = moved;
    return moved;
  }

  /** Takes every book on the tables and on the trays to the racks. */
  async fillRacks(rack = this.rack) {
    const moved = await this.moveAll(this.sim.books.filter(({ id, isOut }) => !isOut && this.slotWith(id) === undefined).map(({ id }) => id), 'racks', rack, { all: true });
    const full = this.shelved.size === this.cell.slots.length ? ' The racks are full.' : '';
    return moved ? `Done. Moved ${count(moved)} to the racks.${full}` : `No book is on a table.${full}`;
  }

  /** Fetches a few books from anywhere in the racks, or those of `args.ids` that are not there yet. */
  async fetchBooks(args) {
    const { table } = args;
    if (!args.ids) {
      const left = [...this.shelved.values()];
      args.ids = [];
      while (args.ids.length < FETCH && left.length) args.ids.push(...left.splice(Math.floor(Math.random() * left.length), 1));
    }
    const moved = await this.moveAll(args.ids.filter((id) => !this.isAt(id, table || 'table')), table || 'table');
    return `Done. Moved ${count(moved)} to the ${table || 'tables'}.`;
  }

  /** Has the robots look at the racks and tables `names`. Resolves to what they found, in words, or to null if stopped. */
  async takeStock(names = [...this.rackNames, ...this.cell.tables.map(({ name }) => name)]) {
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
    const onTable = new Set(this.seenOnTables().map((d) => d.id)), hidden = [...this.tabled].filter(([, { table, seen }]) => !seen && names.includes(table)).map(([id]) => id);
    const list = (ids) => (ids.length > 6 ? `${ids.length} books` : ids.map((id) => this.nameOf(id)).join(', '));
    const moved = [...this.shelved].filter(([slot, id]) => before.get(id) !== slot).map(([, id]) => id);
    const gone = [...before.keys()].filter((id) => !this.isStored(id) && !onTable.has(id));
    return `Done. ${count(this.shelved.size)} in the racks${names.some((name) => this.cell.isTable(name)) ? ` and ${onTable.size} in sight on the tables` : ''}. `
      + (hidden.length ? `Probably under others: ${list(hidden)}. ` : '')
      + (moved.length ? `Not where the list had them: ${list(moved)}.` : 'All are where the list has them.')
      + (gone.length ? ` Not found: ${list(gone)}.` : '')
      + (this.unclear.size ? ` Not clear what is in ${this.unclear.size === 1 ? 'one place' : `${this.unclear.size} places`}, so nothing goes there.` : '');
  }

  /** Has one robot look at all of a table or rack, and puts the pictures in the `album`, for somebody with a question. */
  async glance(place, album) {
    const worker = this.workers.find((one) => one.place === place) ?? this.workers.find((one) => !one.isTaken(place)) ?? this.selected;
    worker.isFresh = false;
    await this.together(async () => {
      worker.album = album;
      try {
        await worker.checkRack(place);
      } finally {
        worker.album = null;
      }
    }, [worker]);
    return this.job.stopped ? null : `Done. Looked at the ${place}${this.cell.isTable(place) ? '' : ' rack'}.`;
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
            if (await worker.move(move.id, move.slot === null ? 'tray' : 'racks', { slot: move.slot ?? undefined, patient: true }) === null) return;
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

  /**
   * Has the server turn a request in plain words into actions, and carries them out. If the answer has a `talk`, somebody clever leads:
   * the server hears how each of them went, and says what comes next. Resolves to what was done, in words.
   */
  async fulfil(args) {
    const { job } = this;
    const consult = async (more) => {
      for (const worker of this.workers) worker.say('Waiting for what to do…');
      const books = this.sim.books.filter(({ isOut }) => !isOut).map(({ id, title, colorName }) => ({ id, title, color: colorName, place: this.rackOf(id) }));
      const send = () => this.unlessStopped(post('/api/ask', { text: args.text, books, ...more }));
      const answer = await send().catch((e) => {
        if (!e.slow || job.stopped) throw e;
        for (const worker of this.workers) worker.say(`${e.slow} is slow. Trying again…`);
        return send();
      });
      if (answer) Object.assign(args, { done: 0, results: [] }, answer);
    };
    args.moved ??= 0;
    this.tell(args.reply ?? '', args.by);
    if (!args.actions) await consult({});
    let said = '';
    while (!job.stopped) {
      const { actions, talk } = args;
      this.tell(args.reply, args.by);
      for (const action of actions.slice(args.done)) {
        let result, failed = false;
        try {
          result = await this.act(action);
        } catch (e) {
          if (!talk) throw e;
          [result, failed] = [{ said: e.message }, true];
        }
        if (job.stopped) return null;
        if (failed) await this.recover();
        args.moved += result.moved ?? 0;
        args.results.push({ call: action.call, said: result.said ?? (action.do === 'move' ? `Done. Moved ${count(result.moved)}.` : 'Done.'), failed });
        args.done += 1;
        said = result.said ?? said;
      }
      if (talk && actions.length) {
        await consult({ talk, results: args.results });
        continue;
      }
      if (talk) return 'Done.';  // the reply tells the rest
      if (said) return said;
      if (args.moved) return `Done. Moved ${count(args.moved)}.`;
      return actions.some((action) => action.do === 'drive') ? 'Done.' : actions.length ? 'Already there.' : 'Ready.';
    }
    return null;
  }

  /** Carries out one action, see server/ask.py. Resolves to { moved, said }: how many books were moved, or what was done in words. */
  async act({ do: what, books, to, by }) {
    if (what === 'drive') {
      await this.drive(to === 'table' ? this.cell.tables[0].name : to);
      return {};
    }
    if (what === 'check') return { said: await this.takeStock(to === 'racks' ? this.rackNames : [to]) };
    if (what === 'sort') return { said: await this.sortBooks(to === 'racks' ? '' : to, by) };
    const toTable = to === 'table' || this.cell.isTable(to);
    return { moved: await this.moveAll(books.filter((id) => !this.isAt(id, to)), toTable ? to : 'racks', toTable || to === 'racks' ? '' : to) };
  }

  /** After something has failed: puts away what the robots hold, and makes them ready for something else. */
  async recover() {
    this.makeReady();
    if (!this.workers.some(({ machine }) => machine.held)) return;
    await this.putAway();
    if (!this.job.stopped) this.makeReady();
  }

  /** What `promise` resolves to, or null as soon as somebody stops the job. */
  async unlessStopped(promise) {
    const { job } = this;
    let timer;
    const stopped = new Promise((resolve) => { timer = setInterval(() => { if (job.stopped) resolve(null); }, 100); });
    try {
      return await Promise.race([promise, stopped]);
    } finally {
      clearInterval(timer);
    }
  }
}

const colorRank = new Map(COLORS.map(([name], i) => [name, i]));
const ORDERS = {
  title: (a, b) => a.title.localeCompare(b.title, 'en'),
  color: (a, b) => colorRank.get(a.colorName) - colorRank.get(b.colorName) || ORDERS.title(a, b),
};
