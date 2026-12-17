import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { CampusMapper } from '../mappers/campus.mapper';
import type {
  CreateBuildingDTO,
  CreatePlaceDTO,
  CreateServiceDTO,
  CreateSportsFacilityDTO,
  UpdateBuildingDTO,
  UpdateBuildingStatusDTO,
  UpdatePlaceDTO,
  UpdatePlaceStatusDTO,
  UpdateServiceDTO,
  UpdateSportsFacilityDTO,
} from '../models/dto/request/admin-campus.request.dto';
import type { ICampusService } from '../services/campus.service';

interface IdParam {
  id: string;
}

export class AdminCampusController {
  constructor(
    private readonly campusService: ICampusService,
    private readonly mapper: CampusMapper,
  ) {}

  createBuilding = async (
    request: FastifyRequest<{ Body: CreateBuildingDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const building = await this.campusService.createBuilding(request.body, actor, request.ip);
    return reply.status(201).send(this.mapper.toBuildingResponse(building));
  };

  updateBuilding = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdateBuildingDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const building = await this.campusService.updateBuilding(request.params.id, request.body, actor, request.ip);
    return reply.status(200).send(this.mapper.toBuildingResponse(building));
  };

  setBuildingStatus = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdateBuildingStatusDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const building = await this.campusService.setBuildingStatus(
      request.params.id,
      request.body.isActive,
      actor,
      request.ip,
      request.body.reason,
    );
    return reply.status(200).send(this.mapper.toBuildingResponse(building));
  };

  createPlace = async (
    request: FastifyRequest<{ Body: CreatePlaceDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const place = await this.campusService.createPlace(request.body, actor, request.ip);
    return reply.status(201).send(this.mapper.toPlaceResponse(place));
  };

  updatePlace = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdatePlaceDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const place = await this.campusService.updatePlace(request.params.id, request.body, actor, request.ip);
    return reply.status(200).send(this.mapper.toPlaceResponse(place));
  };

  setPlaceStatus = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdatePlaceStatusDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const place = await this.campusService.setPlaceStatus(request.params.id, request.body.isActive, actor, request.ip);
    return reply.status(200).send(this.mapper.toPlaceResponse(place));
  };

  createService = async (
    request: FastifyRequest<{ Body: CreateServiceDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const service = await this.campusService.createService(request.body, actor, request.ip);
    return reply.status(201).send(this.mapper.toServiceResponse(service));
  };

  updateService = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdateServiceDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const service = await this.campusService.updateService(request.params.id, request.body, actor, request.ip);
    return reply.status(200).send(this.mapper.toServiceResponse(service));
  };

  deleteService = async (
    request: FastifyRequest<{ Params: IdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.campusService.deleteService(request.params.id, actor, request.ip);
    return reply.status(200).send({ message: 'Servicio eliminado correctamente.' });
  };

  createSportsFacility = async (
    request: FastifyRequest<{ Body: CreateSportsFacilityDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const facility = await this.campusService.createSportsFacility(request.body, actor, request.ip);
    return reply.status(201).send(this.mapper.toSportsResponse(facility));
  };

  updateSportsFacility = async (
    request: FastifyRequest<{ Params: IdParam; Body: UpdateSportsFacilityDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const facility = await this.campusService.updateSportsFacility(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(this.mapper.toSportsResponse(facility));
  };
}
