/**
 * The full capability set to send when one service's scheduling changes. The endpoint replaces the
 * whole set, so every other service goes back exactly as it was; a service the employee was not yet
 * assigned to is added, which is how the office assigns it from the service card.
 */
export function buildCapabilitiesPayload(capabilities, { serviceId, maxStudents, availabilityWindows }) {
  const existing = Array.isArray(capabilities) ? capabilities : [];
  const rows = existing.map((capability) => ({
    service_id: capability.service_id,
    max_students: capability.service_id === serviceId ? maxStudents : (capability.max_students || 1),
    availability_windows: capability.service_id === serviceId
      ? availabilityWindows
      : (capability.availability_windows || []),
  }));
  if (!existing.some((capability) => capability.service_id === serviceId)) {
    rows.push({ service_id: serviceId, max_students: maxStudents, availability_windows: availabilityWindows });
  }
  return rows;
}

/**
 * The services a weekly lesson of this instructor can be of: only those the instructor gives. With no
 * instructor chosen, all of them. `keepServiceId` stays in the list (a service chosen before the
 * instructor, or the saved one), so the form can say what is wrong with it.
 */
export function servicesOfInstructor(services, instructor, keepServiceId = '') {
  if (!instructor) return services;
  const given = new Set((instructor.service_capabilities || []).map((capability) => String(capability.service_id)));
  return services.filter((service) => given.has(String(service.id)) || String(service.id) === String(keepServiceId || ''));
}
