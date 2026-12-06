// @ts-check

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  // Data-quality findings. One row per (code, subject); they reopen if the condition returns.
  await knex.schema.createTable('exceptions', table => {
    table.increments('id');
    table.string('code').notNullable().index();
    table.string('subject').notNullable();
    table.string('team').nullable().index();
    table.string('severity').notNullable();
    table.text('detail').notNullable();
    table.string('source').notNullable(); // composer | job
    table.string('status').notNullable().defaultTo('open').index(); // open | resolved | dismissed
    table.timestamp('first_seen').notNullable().defaultTo(knex.fn.now());
    table.timestamp('last_seen').notNullable().defaultTo(knex.fn.now());
    table.string('assigned_to').nullable().index();
    table.text('dismissed_reason').nullable();
    table.timestamp('resolved_at').nullable();
    table.unique(['code', 'subject']);
  });

  // What the directory said last night, to notice managers changing.
  await knex.schema.createTable('user_snapshot', table => {
    table.string('user').primary();
    table.string('manager').nullable();
    table.string('department').nullable();
    table.string('title').nullable();
    table.boolean('enabled').notNullable().defaultTo(true);
    table.timestamp('seen_at').notNullable().defaultTo(knex.fn.now());
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('user_snapshot');
  await knex.schema.dropTable('exceptions');
};
