// @ts-check

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  // A reviewable proposal built from the directory's manager graph (see bootstrap.ts).
  await knex.schema.createTable('drafts', table => {
    table.increments('id');
    table.text('payload').notNullable();
    table.string('status').notNullable().defaultTo('draft'); // draft | applied | discarded
    table.string('created_by').notNullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('drafts');
};
