import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
import {
  BusinessRuleException,
  ConflictException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { resolveAdminActorId } from '../../../../shared/security/identity';
import {
  Building,
  CampusPlace,
  CampusService,
} from '../../models/domain/building';
import type { Faculty } from '../../models/domain/faculty';
import { SportsFacility } from '../../models/domain/sports';
import type { AcademicProgram } from '../../models/domain/program';
import type {
  CreateBuildingDTO,
  CreatePlaceDTO,
  CreateServiceDTO,
  CreateSportsFacilityDTO,
  UpdateBuildingDTO,
  UpdatePlaceDTO,
  UpdateServiceDTO,
  UpdateSportsFacilityDTO,
} from '../../models/dto/request/admin-campus.request.dto';
import type {
  ICampusRepository,
  PlacesFilter,
  ProgramsFilter,
  ServicesFilter,
} from '../../repositories/campus.repository';
import type { CampusAdminActor, ICampusService } from '../campus.service';

export class CampusServiceImpl implements ICampusService {
  constructor(
    private readonly campusRepository: ICampusRepository,
    private readonly unitOfWork?: IUnitOfWork,
  ) {}

  private requireUnitOfWork(operation: string): IUnitOfWork {
    if (!this.unitOfWork) {
      throw new Error(`IUnitOfWork is required to execute ${operation} atomically.`);
    }
    return this.unitOfWork;
  }

  // ---------------------------------------------------------------------------
  // Public catalog queries
  // ---------------------------------------------------------------------------

  async getBuildings(): Promise<Building[]> {
    return this.campusRepository.findActiveBuildings();
  }

  async getBuildingById(identifier: string): Promise<Building> {
    const building = await this.campusRepository.findBuildingByIdOrCode(identifier, { activeOnly: true });
    if (!building) {
      throw new ResourceNotFoundException(`Edificio con identificador o código '${identifier}' no encontrado.`);
    }
    return building;
  }

  async getPlaces(filter?: PlacesFilter): Promise<CampusPlace[]> {
    return this.campusRepository.findActivePlaces(filter);
  }

  async getServices(filter?: ServicesFilter): Promise<CampusService[]> {
    return this.campusRepository.findActiveServices(filter);
  }

  async getFaculties(): Promise<Faculty[]> {
    return this.campusRepository.findActiveFaculties();
  }

  async getSportsFacilities(): Promise<SportsFacility[]> {
    return this.campusRepository.findActiveSportsFacilities();
  }

  async getPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]> {
    if (filter?.facultyId) {
      const faculty = await this.campusRepository.findFacultyById(filter.facultyId);
      if (!faculty) {
        throw new ResourceNotFoundException('Facultad no encontrada.');
      }
    }
    return this.campusRepository.findAcademicPrograms(filter);
  }

  // ---------------------------------------------------------------------------
  // Administrative management (Governance, RN-013, RN-020)
  // ---------------------------------------------------------------------------

  async createBuilding(dto: CreateBuildingDTO, actor: CampusAdminActor, ipAddress: string): Promise<Building> {
    const actorId = resolveAdminActorId(actor);
    const existing = await this.campusRepository.findBuildingByIdOrCode(dto.code);
    if (existing) {
      throw new ConflictException(`Ya existe un edificio con el código '${dto.code}'.`);
    }

    const building = new Building({
      code: dto.code,
      name: dto.name,
      description: dto.description ?? null,
      svgElementId: dto.svgElementId ?? null,
      imageUrl: dto.imageUrl ?? null,
      floorsCount: dto.floorsCount,
      academicInfo: dto.academicInfo ?? null,
      latitude: dto.latitude ?? null,
      longitude: dto.longitude ?? null,
      isActive: true,
    });

    return this.requireUnitOfWork('createBuilding').execute(async (tx) => {
      const created = await this.campusRepository.createBuilding(building, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'BUILDING_CREATED',
          targetEntity: 'Building',
          targetId: created.id ?? created.code,
          payload: { code: created.code, name: created.name },
          ipAddress,
        },
        tx,
      );

      return created;
    });
  }

  async updateBuilding(id: string, dto: UpdateBuildingDTO, actor: CampusAdminActor, ipAddress: string): Promise<Building> {
    const actorId = resolveAdminActorId(actor);
    const building = await this.campusRepository.findBuildingByIdOrCode(id);
    if (!building) {
      throw new ResourceNotFoundException(`Edificio con ID '${id}' no encontrado.`);
    }

    return this.requireUnitOfWork('updateBuilding').execute(async (tx) => {
      const updated = await this.campusRepository.updateBuilding(id, dto, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'BUILDING_UPDATED',
          targetEntity: 'Building',
          targetId: id,
          payload: dto as Record<string, unknown>,
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }

  async setBuildingStatus(
    id: string,
    isActive: boolean,
    actor: CampusAdminActor,
    ipAddress: string,
    reason?: string,
  ): Promise<Building> {
    const actorId = resolveAdminActorId(actor);
    const building = await this.campusRepository.findBuildingByIdOrCode(id);
    if (!building) {
      throw new ResourceNotFoundException(`Edificio con ID '${id}' no encontrado.`);
    }

    return this.requireUnitOfWork('setBuildingStatus').execute(async (tx) => {
      await this.campusRepository.lockBuildingForUpdate(id, tx);
      // MC-RN-110: Block deactivation while future PUBLISHED or PENDING_APPROVAL events exist
      if (!isActive) {
        const futureEventsCount = await this.campusRepository.countFutureEventsInBuilding(id, tx);
        if (futureEventsCount > 0) {
          throw new ConflictException(
            `No se puede inactivar el edificio '${building.name}' porque tiene ${futureEventsCount} eventos futuros programados o pendientes de aprobación. Debe reubicarlos primero (MC-RN-110).`,
          );
        }
      }

      const updated = await this.campusRepository.updateBuildingStatus(id, isActive, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'BUILDING_STATUS_UPDATED',
          targetEntity: 'Building',
          targetId: id,
          payload: { isActive, reason: reason ?? null },
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }

  async createPlace(dto: CreatePlaceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace> {
    const actorId = resolveAdminActorId(actor);
    const building = await this.campusRepository.findBuildingByIdOrCode(dto.buildingId);
    if (!building) {
      throw new ResourceNotFoundException(`Edificio con ID '${dto.buildingId}' no encontrado.`);
    }

    // RN-020: Physical capacity validation
    if (dto.maxPhysicalCapacity <= 0) {
      throw new BusinessRuleException('El aforo físico máximo debe ser mayor a 0 (RN-020).');
    }

    const place = new CampusPlace({
      buildingId: dto.buildingId,
      name: dto.name,
      floor: dto.floor,
      maxPhysicalCapacity: dto.maxPhysicalCapacity,
      type: dto.type,
      isActive: true,
    });

    return this.requireUnitOfWork('createPlace').execute(async (tx) => {
      const created = await this.campusRepository.createPlace(place, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'PLACE_CREATED',
          targetEntity: 'CampusPlace',
          targetId: created.id ?? created.name,
          payload: { name: created.name, buildingId: created.buildingId, capacity: created.maxPhysicalCapacity },
          ipAddress,
        },
        tx,
      );

      return created;
    });
  }

  async updatePlace(id: string, dto: UpdatePlaceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace> {
    const actorId = resolveAdminActorId(actor);
    const place = await this.campusRepository.findPlaceById(id);
    if (!place) {
      throw new ResourceNotFoundException(`Espacio o aula con ID '${id}' no encontrado.`);
    }

    // RN-020: Physical capacity validation
    if (dto.maxPhysicalCapacity !== undefined && dto.maxPhysicalCapacity <= 0) {
      throw new BusinessRuleException('El aforo físico máximo debe ser mayor a 0 (RN-020).');
    }

    return this.requireUnitOfWork('updatePlace').execute(async (tx) => {
      const updated = await this.campusRepository.updatePlace(id, dto, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'PLACE_UPDATED',
          targetEntity: 'CampusPlace',
          targetId: id,
          payload: dto as Record<string, unknown>,
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }

  async setPlaceStatus(id: string, isActive: boolean, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace> {
    const actorId = resolveAdminActorId(actor);
    const place = await this.campusRepository.findPlaceById(id);
    if (!place) {
      throw new ResourceNotFoundException(`Espacio o aula con ID '${id}' no encontrado.`);
    }

    return this.requireUnitOfWork('setPlaceStatus').execute(async (tx) => {
      // Lock order: buildings -> campus_places -> events (deadlock-free with event creation).
      await this.campusRepository.lockBuildingForUpdate(place.buildingId, tx);
      await this.campusRepository.lockPlaceForUpdate(id, tx);
      // MC-RN-110: Block deactivation while future PUBLISHED or PENDING_APPROVAL events exist
      if (!isActive) {
        const futureEventsCount = await this.campusRepository.countFutureEventsInPlace(place.buildingId, place.name, tx);
        if (futureEventsCount > 0) {
          throw new ConflictException(
            `No se puede inactivar el espacio '${place.name}' porque tiene ${futureEventsCount} eventos futuros programados o pendientes de aprobación (MC-RN-110).`,
          );
        }
      }

      const updated = await this.campusRepository.updatePlaceStatus(id, isActive, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'PLACE_STATUS_UPDATED',
          targetEntity: 'CampusPlace',
          targetId: id,
          payload: { isActive },
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }

  async createService(dto: CreateServiceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusService> {
    const actorId = resolveAdminActorId(actor);
    const building = await this.campusRepository.findBuildingByIdOrCode(dto.buildingId);
    if (!building) {
      throw new ResourceNotFoundException(`Edificio con ID '${dto.buildingId}' no encontrado.`);
    }

    const service = new CampusService({
      name: dto.name,
      serviceType: dto.serviceType,
      operatingHours: dto.operatingHours ?? null,
      phone: dto.phone ?? null,
      buildingId: dto.buildingId,
      isActive: true,
    });

    return this.requireUnitOfWork('createService').execute(async (tx) => {
      const created = await this.campusRepository.createService(service, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'SERVICE_CREATED',
          targetEntity: 'CampusService',
          targetId: created.id ?? created.name,
          payload: { name: created.name, serviceType: created.serviceType },
          ipAddress,
        },
        tx,
      );

      return created;
    });
  }

  async updateService(id: string, dto: UpdateServiceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusService> {
    const actorId = resolveAdminActorId(actor);
    const service = await this.campusRepository.findServiceById(id);
    if (!service) {
      throw new ResourceNotFoundException(`Servicio de campus con ID '${id}' no encontrado.`);
    }

    return this.requireUnitOfWork('updateService').execute(async (tx) => {
      const updated = await this.campusRepository.updateService(id, dto, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'SERVICE_UPDATED',
          targetEntity: 'CampusService',
          targetId: id,
          payload: dto as Record<string, unknown>,
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }

  async deleteService(id: string, actor: CampusAdminActor, ipAddress: string): Promise<void> {
    const actorId = resolveAdminActorId(actor);
    const service = await this.campusRepository.findServiceById(id);
    if (!service) {
      throw new ResourceNotFoundException(`Servicio de campus con ID '${id}' no encontrado.`);
    }

    await this.requireUnitOfWork('deleteService').execute(async (tx) => {
      await this.campusRepository.deleteService(id, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'SERVICE_DELETED',
          targetEntity: 'CampusService',
          targetId: id,
          payload: { name: service.name },
          ipAddress,
        },
        tx,
      );
    });
  }

  async createSportsFacility(
    dto: CreateSportsFacilityDTO,
    actor: CampusAdminActor,
    ipAddress: string,
  ): Promise<SportsFacility> {
    const actorId = resolveAdminActorId(actor);
    const svgElementId = dto.svgElementId?.trim() || `ECI-${dto.code}`;
    const uow = this.requireUnitOfWork('createSportsFacility');

    return uow.execute(async (tx) => {
      const existing = await this.campusRepository.findSportsFacilityByCodeOrSvgId(
        dto.code,
        svgElementId,
        undefined,
        tx,
      );
      if (existing) {
        throw new ConflictException(
          `Ya existe un escenario deportivo con código '${dto.code}' o identificador SVG '${svgElementId}'.`,
        );
      }

      const facility = new SportsFacility({
        code: dto.code,
        name: dto.name,
        sportTypes: dto.sportTypes,
        svgElementId,
        latitude: dto.latitude ?? null,
        longitude: dto.longitude ?? null,
        isActive: dto.isActive ?? true,
      });

      const created = await this.campusRepository.createSportsFacility(facility, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'SPORTS_FACILITY_CREATED',
          targetEntity: 'SportsFacility',
          targetId: created.id ?? created.code,
          payload: {
            code: created.code,
            name: created.name,
            svgElementId: created.svgElementId,
            isActive: created.isActive,
          },
          ipAddress,
        },
        tx,
      );

      return created;
    });
  }

  async updateSportsFacility(
    id: string,
    dto: UpdateSportsFacilityDTO,
    actor: CampusAdminActor,
    ipAddress: string,
  ): Promise<SportsFacility> {
    const actorId = resolveAdminActorId(actor);
    const uow = this.requireUnitOfWork('updateSportsFacility');

    return uow.execute(async (tx) => {
      const existing = await this.campusRepository.findSportsFacilityById(id, tx);
      if (!existing) {
        throw new ResourceNotFoundException(`Escenario deportivo con ID '${id}' no encontrado.`);
      }

      const nextCode = dto.code ?? existing.code;
      const nextSvgId = dto.svgElementId ?? existing.svgElementId;
      if (dto.code !== undefined || dto.svgElementId !== undefined) {
        const collision = await this.campusRepository.findSportsFacilityByCodeOrSvgId(
          nextCode,
          nextSvgId,
          id,
          tx,
        );
        if (collision) {
          throw new ConflictException(
            `Ya existe otro escenario deportivo con código '${nextCode}' o identificador SVG '${nextSvgId}'.`,
          );
        }
      }

      const updated = await this.campusRepository.updateSportsFacility(id, dto, tx);

      await this.campusRepository.logAudit(
        {
          actorId,
          action: 'SPORTS_FACILITY_UPDATED',
          targetEntity: 'SportsFacility',
          targetId: id,
          payload: dto as Record<string, unknown>,
          ipAddress,
        },
        tx,
      );

      return updated;
    });
  }
}
