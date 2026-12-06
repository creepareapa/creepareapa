// @ts-check

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  // Archived groups keep their history and ownership references but take no members.
  await knex.schema.alterTable('groups', table => {
    table.boolean('archived').notNullable().defaultTo(false);
  });

  // "Request a new team": anyone may ask, the parent's lead decides.
  await knex.schema.createTable('group_requests', table => {
    table.increments('id');
    table.string('name').notNullable();
    table.string('display_name').notNullable();
    table.text('description').nullable();
    table.string('parent').notNullable().index();
    table.string('proposed_lead').notNullable();
    table.text('reason').nullable();
    table.string('requested_by').notNullable();
    table.string('status').notNullable().defaultTo('pending');
    table.string('decided_by').nullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.schema.dropTable('group_requests');
  await knex.schema.alterTable('groups', table => {
    table.dropColumn('archived');
  });
};
