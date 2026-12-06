// @ts-check

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.schema.createTable('groups', table => {
    table.string('name').primary();
    table.string('type').notNullable();
    table.string('display_name');
    table.text('description');
    table.string('parent').nullable().index();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('memberships', table => {
    table.increments('id');
    table.string('user').notNullable().index();
    table.string('team').notNullable().index();
    table.string('role').notNullable().defaultTo('member');
    table.integer('allocation').notNullable().defaultTo(100);
    table.boolean('is_primary').notNullable().defaultTo(false);
    // 'pending' until a lead approves; only 'active' rows reach the catalog.
    table.string('status').notNullable().defaultTo('active');
    table.string('start_date').nullable();
    // Memberships are ended, never deleted, so history and audit stay intact.
    table.string('end_date').nullable();
    table.string('requested_by').nullable();
    table.string('created_by').nullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('audit_log', table => {
    table.increments('id');
    table.timestamp('at').notNullable().defaultTo(knex.fn.now()).index();
    table.string('actor').notNullable();
    table.string('action').notNullable();
    // group name or user name the action is about; used to build team pages
    table.string('subject').notNullable().index();
    table.string('team').nullable().index();
    table.text('details').nullable();
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('audit_log');
  await knex.schema.dropTable('memberships');
  await knex.schema.dropTable('groups');
};
